// Lazy chunk: the benchmark suite. One entry for /benchmarks (catalog + history), /benchmarks/runs/:id (a run) and
// /benchmarks/compare?ids= (side-by-side); everything it renders lives in ./bench and stays out of the main bundle.
import { useRoute, useSearch } from 'wouter';
import { CodingTest } from './bench/coding/CodingTest';
import { Compare } from './bench/Compare';
import { Home } from './bench/Home';
import { RunView } from './bench/RunView';
import './bench/bench.css';

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export default function Benchmarks() {
  const [isRun, params] = useRoute<{ id: string }>('/benchmarks/runs/:id');
  const [isCompare] = useRoute('/benchmarks/compare');
  const [coding] = useRoute('/benchmarks/coding');
  const search = useSearch();
  if (coding) return <CodingTest />;
  if (isRun) {
    const id = decode(params.id);
    return <RunView key={id} id={id} />;
  }
  if (isCompare) return <Compare />;
  const runParam = new URLSearchParams(search).get('run');
  if (runParam) return <RunView key={runParam} id={runParam} />;
  return <Home />;
}
