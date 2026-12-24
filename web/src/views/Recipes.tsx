// Lazy chunk: /recipes. Any running or just-ended serve first, then the recipes the console found on GitHub.
// Everything it renders lives in ./recipes and stays out of the main bundle.
import { BookOpen, RotateCw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { Badge } from '../design/components/Badge';
import { Banner } from '../design/components/Banner';
import { Button, IconButton } from '../design/components/Button';
import { EmptyState } from '../design/components/EmptyState';
import { Panel } from '../design/components/Panel';
import { ProblemState } from '../design/components/ProblemState';
import { RelTime } from '../design/components/RelTime';
import { Select } from '../design/components/Select';
import { Skeleton } from '../design/components/Skeleton';
import { updateSearchParams } from '../lib/prefs';
import type { Problem, Recipe } from '../lib/types';
import { useServes } from '../store/serve';
import { useRecipes, useServeList } from './recipes/hooks';
import { filterRecipes, recentEndedServes, recipeFamily, serveDomId, shownServes } from './recipes/model';
import { RecipeCard } from './recipes/RecipeCard';
import { ServeDialog } from './recipes/ServeDialog';
import { ServePanel } from './recipes/ServePanel';
import './recipes/recipes.css';

export default function Recipes() {
  const search = useSearch();
  const [pathname, navigate] = useLocation();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const query = params.get('q') ?? '';
  const familyParam = params.get('family')?.trim() ?? '';
  const family = familyParam || 'all';

  const syncFilters = useCallback(
    (patch: { q?: string | null; family?: string | null }) => {
      const nextSearch = updateSearchParams(patch, search);
      navigate(`${pathname}${nextSearch}`, { replace: true });
    },
    [navigate, pathname, search],
  );

  const { view, loading, failure, refresh } = useRecipes();
  const servesProblem = useServeList();
  const all = useServes((s) => s.serves);
  const serves = useMemo(() => shownServes(all), [all]);
  const recentServes = useMemo(() => recentEndedServes(all), [all]);
  const [recentOpen, setRecentOpen] = useState(false);
  const [picked, setPicked] = useState<Recipe | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  // A new serve appears at the top of the page, above the card that was clicked: take the reader to it.
  useEffect(() => {
    if (!started) return;
    window.scrollTo(0, 0);
    document.getElementById(serveDomId(started))?.querySelector<HTMLElement>('.panel__title')?.focus({ preventScroll: true });
  }, [started]);

  // GitHub could not be asked (view.problem), or the console could not (failure): either way the last list stays.
  const problem = failure?.problem ?? view?.problem ?? null;
  const recipes = useMemo(() => view?.recipes ?? [], [view]);
  const families = useMemo(() => {
    const set = new Set<string>();
    for (const r of recipes) set.add(recipeFamily(r));
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [recipes]);
  const filteredRecipes = useMemo(() => filterRecipes(recipes, query, family), [recipes, query, family]);
  const hasFilters = Boolean(query.trim()) || family !== 'all';

  return (
    <div className="view recipes">
      <h1 className="visually-hidden">Recipes</h1>
      <header className="recipes-intro">
        <p className="recipes-intro__text">
          A recipe is a tested way to run one model on DGX Spark: the image, the weights and the arguments, published
          as a GitHub repository. Serve starts it on your Sparks. Before anything starts, Sparkline shows the commit
          and the exact commands each node will run, and it never runs a script from the recipe. Browse the public
          DGX Spark recipe catalog at{' '}
          <a href="https://github.com/sfxnz/spark-recipes" target="_blank" rel="noreferrer">
            github.com/sfxnz/spark-recipes
          </a>
          .
        </p>
      </header>

      {serves.map((s) => <ServePanel key={s.id} serve={s} />)}
      {recentServes.length > 0 ? (
        <details className="recipes-recent" open={recentOpen} onToggle={(e) => { setRecentOpen(e.currentTarget.open); }}>
          <summary>Recent serves ({recentServes.length})</summary>
          {recentOpen ? (
            <div className="recipes-recent__list">
              {recentServes.map((s) => <ServePanel key={s.id} serve={s} />)}
            </div>
          ) : null}
        </details>
      ) : null}
      {servesProblem && !failure ? <Notice problem={servesProblem} /> : null}

      {!view && loading ? (
        <ListSkeleton />
      ) : failure?.off ? (
        <Panel label="Recipes are turned off">
          <ProblemState message={failure.problem.message} cause={failure.problem.cause} fix={failure.problem.fix} onRetry={refresh} retryLabel="Check again" as="h2" />
        </Panel>
      ) : !recipes.length && problem ? (
        <Panel label="Recipes">
          <ProblemState message={problem.message} cause={problem.cause} fix={problem.fix} onRetry={refresh} as="h2" />
        </Panel>
      ) : (
        <section className="recipes-list" aria-labelledby="recipes-list-h">
          <header className="recipes-list__head">
            <div>
              <div className="recipes-list__title">
                <h2 id="recipes-list-h" className="t-eyebrow">{view ? `Recipes from github.com/${view.owner}` : 'Recipes'}</h2>
                {recipes.length ? <Badge tone="neutral" size="sm">{filteredRecipes.length}</Badge> : null}
              </div>
              {view?.fetched_ts ? <p className="recipes-list__when"><RelTime ts={view.fetched_ts} intervalMs={30_000} prefix="Updated " /></p> : null}
            </div>
            <div className="recipes-list__tools">
              {recipes.length || hasFilters ? (
                <>
                  <div className="recipes-search">
                    <Search className="recipes-search__icon" aria-hidden="true" />
                    <input
                      type="search"
                      className="input recipes-search__input"
                      aria-label="Filter recipes"
                      placeholder="Filter recipes or models…"
                      value={query}
                      onChange={(e) => { syncFilters({ q: e.target.value || null }); }}
                    />
                    {query ? (
                      <IconButton
                        size="sm"
                        variant="ghost"
                        className="recipes-search__clear"
                        aria-label="Clear recipe search"
                        icon={<X />}
                        onClick={() => { syncFilters({ q: null }); }}
                      />
                    ) : null}
                  </div>
                  <Select
                    size="sm"
                    aria-label="Filter by family"
                    value={family}
                    onChange={(e) => {
                      const v = e.target.value;
                      syncFilters({ family: v === 'all' ? null : v });
                    }}
                  >
                    <option value="all">All families</option>
                    {families.map((f) => <option key={f} value={f}>{f}</option>)}
                    {family !== 'all' && !families.some((f) => f.toLowerCase() === family.toLowerCase()) ? (
                      <option value={family}>{family}</option>
                    ) : null}
                  </Select>
                </>
              ) : null}
              <Button variant="secondary" size="sm" icon={<RotateCw />} disabled={loading} onClick={refresh}>
                {loading ? 'Refreshing…' : 'Refresh'}
              </Button>
            </div>
          </header>
          {problem ? <Notice problem={problem} /> : null}
          {filteredRecipes.length ? (
            <ul className="recipes-cards">
              {filteredRecipes.map((r) => (
                <li key={`${r.owner}/${r.repo}`}>
                  <RecipeCard recipe={r} onServe={() => { setPicked(r); }} />
                </li>
              ))}
            </ul>
          ) : recipes.length ? (
            <Panel label="No matching recipes">
              <EmptyState
                icon={BookOpen}
                title="No matching recipes"
                action={
                  hasFilters ? (
                    <Button size="sm" variant="secondary" onClick={() => { syncFilters({ q: null, family: null }); }}>
                      Clear filters
                    </Button>
                  ) : undefined
                }
              >
                No recipes match the current search or family filter.
              </EmptyState>
            </Panel>
          ) : (
            <Panel label="No recipes">
              <EmptyState icon={BookOpen} title="No recipes yet">
                {view ? `github.com/${view.owner} has no repository that looks like a recipe.` : null}
              </EmptyState>
            </Panel>
          )}
        </section>
      )}

      {picked ? <ServeDialog key={picked.repo} recipe={picked} onClose={() => { setPicked(null); }} onStarted={(s) => { setPicked(null); setStarted(s.id); }} /> : null}
    </div>
  );
}

/** Something could not be refreshed while what was last known stays on screen: a warning, not an alert. */
function Notice({ problem }: { problem: Problem }) {
  return <Banner tone="warn" title={problem.message} text={[problem.cause, problem.fix].filter(Boolean).join(' ')} />;
}

function ListSkeleton() {
  return (
    <ul className="recipes-cards" aria-busy="true" aria-label="Loading the recipes">
      {Array.from({ length: 3 }, (_, i) => (
        <li key={i}>
          <div className="recipe-card material-regular recipe-card--skeleton">
            <Skeleton width="60%" height="1.125rem" />
            <Skeleton width="40%" height="0.75rem" />
            <Skeleton height="0.75rem" />
            <Skeleton width="80%" height="0.75rem" />
            <div className="recipe-card__foot"><Skeleton width="7.5rem" height="0.75rem" /><Skeleton width="5rem" height="1.75rem" radius="0.5rem" /></div>
          </div>
        </li>
      ))}
    </ul>
  );
}
