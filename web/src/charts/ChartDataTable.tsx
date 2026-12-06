import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '../design/components/Button';
import { formatClock } from '../lib/format';
import '../design/components/Table.css';

export interface TableSeries {
  label: string;
  values: readonly (number | null)[];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** True when timestamps span >= 24 hours or cross a calendar-day boundary. */
export function isMultiDaySpan(ts: readonly number[]): boolean {
  if (ts.length < 2) return false;
  const first = ts[0] ?? 0;
  const last = ts[ts.length - 1] ?? 0;
  if (Math.abs(last - first) >= 86400) return true;
  return new Date(first * 1000).toDateString() !== new Date(last * 1000).toDateString();
}

/** Format epoch-seconds timestamp as `{D} {MMM} {HH}:{mm}` for multi-day / >=24h spans, else `HH:mm:ss`. */
export function formatTableTime(tsSec: number, includeDate: boolean): string {
  if (!includeDate) return formatClock(tsSec);
  const d = new Date(tsSec * 1000);
  const p = (x: number) => String(x).padStart(2, '0');
  const mon = MONTHS[d.getMonth()] ?? '';
  return `${d.getDate()} ${mon} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Escape one CSV field according to RFC 4180. */
export function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Build an RFC-4180 CSV document for all samples in `ts` and `series`. */
export function buildChartCsv(ts: readonly number[], series: readonly TableSeries[]): string {
  const multiDay = isMultiDaySpan(ts);
  const header = ['Timestamp', 'Time', ...series.map((s) => s.label)].map(csvEscape).join(',');
  const lines = [header];
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i] ?? 0;
    const iso = new Date(t * 1000).toISOString();
    const display = formatTableTime(t, multiDay);
    const cells = [
      iso,
      display,
      ...series.map((s) => {
        const v = s.values[i];
        return v == null || Number.isNaN(v) ? '' : String(v);
      }),
    ];
    lines.push(cells.map(csvEscape).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** Bucket-average rows down to at most `maxRows` (nulls ignored; an all-null bucket stays null). */
export function downsampleRows(ts: readonly number[], series: readonly TableSeries[], maxRows: number) {
  const n = ts.length;
  const buckets = Math.min(n, Math.max(1, maxRows));
  const rows: { ts: number; values: (number | null)[] }[] = [];
  if (!n) return rows;
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor((b * n) / buckets);
    const hi = Math.max(lo + 1, Math.floor(((b + 1) * n) / buckets));
    const values = series.map((s) => {
      let sum = 0;
      let count = 0;
      for (let i = lo; i < hi; i++) {
        const v = s.values[i];
        if (v != null && !Number.isNaN(v)) {
          sum += v;
          count++;
        }
      }
      return count ? sum / count : null;
    });
    rows.push({ ts: ts[hi - 1] ?? 0, values });
  }
  return rows;
}

interface Props {
  id?: string;
  caption: string;
  ts: readonly number[];
  series: readonly TableSeries[];
  format: (n: number) => string;
  maxRows?: number;
  pageSize?: number;
}

/** Accessible alternative to a chart: paginated raw samples of the visible range plus RFC-4180 CSV export. */
export function ChartDataTable({ id, caption, ts, series, format, maxRows, pageSize = 25 }: Props) {
  const captionId = useId();
  const [page, setPage] = useState(0);
  const [exportErr, setExportErr] = useState(false);

  const allRows = maxRows !== undefined
    ? downsampleRows(ts, series, maxRows)
    : ts.map((t, i) => ({
        ts: t,
        values: series.map((s) => {
          const v = s.values[i];
          return v == null || Number.isNaN(v) ? null : v;
        }),
      }));

  const multiDay = isMultiDaySpan(ts);
  const totalPages = Math.max(1, Math.ceil(allRows.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const start = safePage * pageSize;
  const pageRows = allRows.slice(start, start + pageSize);

  const onExport = () => {
    try {
      setExportErr(false);
      const csv = buildChartCsv(ts, series);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const slug = caption.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chart-data';
      a.href = url;
      a.download = `${slug}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { URL.revokeObjectURL(url); }, 0);
    } catch {
      setExportErr(true);
    }
  };

  return (
    <div className="chart-table" id={id} role="region" aria-labelledby={captionId}>
      <div className="chart-table__bar">
        <span className="chart-table__meta num">
          {allRows.length === 0
            ? '0 samples'
            : totalPages > 1
              ? `Showing ${start + 1}–${start + pageRows.length} of ${allRows.length} samples`
              : `${allRows.length} ${allRows.length === 1 ? 'sample' : 'samples'}`}
        </span>
        <div className="chart-table__controls">
          {totalPages > 1 ? (
            <nav className="chart-table__pager" aria-label={`${caption} pagination`}>
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronLeft />}
                disabled={safePage === 0}
                onClick={() => { setPage(Math.max(0, safePage - 1)); }}
                aria-label="Previous page"
              >
                Prev
              </Button>
              <span className="chart-table__page num" aria-current="page">
                Page {safePage + 1} of {totalPages}
              </span>
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronRight />}
                disabled={safePage >= totalPages - 1}
                onClick={() => { setPage(Math.min(totalPages - 1, safePage + 1)); }}
                aria-label="Next page"
              >
                Next
              </Button>
            </nav>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            icon={<Download />}
            disabled={ts.length === 0}
            onClick={onExport}
          >
            Export CSV
          </Button>
          {exportErr ? <span className="chart-table__err" role="status">Export failed</span> : null}
        </div>
      </div>
      {/* A scroll box: focusable (and named by the caption) so keyboard users can scroll it with the arrow keys. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <div className="table-wrap chart-table__scroll" style={{ maxHeight: 280 }} tabIndex={0}>
        <table className="table">
          <caption className="table__caption" id={captionId}>
            {caption}
          </caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              {series.map((s) => (
                <th scope="col" key={s.label} className="is-end">{s.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td colSpan={series.length + 1} className="table__empty">No data in this range</td>
              </tr>
            ) : (
              pageRows.map((r, rowIdx) => (
                <tr key={`${r.ts}-${start + rowIdx}`}>
                  <th scope="row">
                    <time dateTime={new Date(r.ts * 1000).toISOString()}>{formatTableTime(r.ts, multiDay)}</time>
                  </th>
                  {r.values.map((v, i) => (
                    <td key={series[i]?.label ?? i} className="is-end">{v === null ? '—' : format(v)}</td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
