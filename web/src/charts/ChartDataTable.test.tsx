import { fireEvent, render, screen } from '@testing-library/react';
import {
  buildChartCsv,
  ChartDataTable,
  csvEscape,
  downsampleRows,
  formatTableTime,
  isMultiDaySpan,
} from './ChartDataTable';

describe('downsampleRows', () => {
  it('bucket-averages to at most maxRows, ignoring gaps', () => {
    const ts = Array.from({ length: 180 }, (_, i) => i);
    const rows = downsampleRows(ts, [{ label: 'a', values: ts.map((i) => (i % 2 ? null : i)) }], 60);
    expect(rows).toHaveLength(60);
    expect(rows[0]).toEqual({ ts: 2, values: [1] }); // mean of 0 and 2 (1 is a gap)
  });
  it('keeps short series as-is and handles empty input', () => {
    expect(downsampleRows([1, 2], [{ label: 'a', values: [5, null] }], 60)).toEqual([{ ts: 1, values: [5] }, { ts: 2, values: [null] }]);
    expect(downsampleRows([], [], 60)).toEqual([]);
  });
});

describe('ChartDataTable', () => {
  it('renders an accessible table with formatted values', () => {
    render(<ChartDataTable caption="GPU temperature" ts={[0, 1]} series={[{ label: 'GPU', values: [70, null] }]} format={(n) => `${n} °C`} />);
    expect(screen.getByRole('table', { name: /GPU temperature/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'GPU' })).toBeInTheDocument();
    expect(screen.getByText('70 °C')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('formats timestamps as {D} {MMM} {HH}:{mm} when span >= 24h or crosses days', () => {
    const day1 = new Date(2026, 9, 3, 16, 20, 0).getTime() / 1000; // 3 Oct 16:20
    const day2 = new Date(2026, 9, 4, 16, 25, 0).getTime() / 1000; // 4 Oct 16:25
    expect(isMultiDaySpan([day1, day1 + 60])).toBe(false);
    expect(isMultiDaySpan([day1, day2])).toBe(true);
    expect(formatTableTime(day1, true)).toBe('3 Oct 16:20');

    render(
      <ChartDataTable
        caption="24h GPU temperature"
        ts={[day1, day2]}
        series={[{ label: 'GPU', values: [60, 72] }]}
        format={(n) => `${n} °C`}
      />,
    );
    expect(screen.getByText('3 Oct 16:20')).toBeInTheDocument();
    expect(screen.getByText('4 Oct 16:25')).toBeInTheDocument();
  });

  it('paginates rows with accessible Prev/Next controls and clamps when data shrinks', () => {
    const ts = Array.from({ length: 55 }, (_, i) => 1_700_000_000 + i);
    const values = ts.map((_, i) => i);
    const { rerender } = render(
      <ChartDataTable caption="Power" ts={ts} series={[{ label: 'W', values }]} format={(n) => `${n} W`} pageSize={25} />,
    );
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    expect(screen.getByText('0 W')).toBeInTheDocument();
    expect(screen.queryByText('25 W')).toBeNull();

    const prev = screen.getByRole('button', { name: 'Previous page' });
    const next = screen.getByRole('button', { name: 'Next page' });
    expect(prev).toBeDisabled();
    fireEvent.click(next);
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
    expect(screen.getByText('25 W')).toBeInTheDocument();

    fireEvent.click(next);
    expect(screen.getByText('Page 3 of 3')).toBeInTheDocument();
    expect(screen.getByText('54 W')).toBeInTheDocument();
    expect(next).toBeDisabled();

    // Shrinking data resets safely into valid page bounds
    rerender(
      <ChartDataTable caption="Power" ts={ts.slice(0, 10)} series={[{ label: 'W', values: values.slice(0, 10) }]} format={(n) => `${n} W`} pageSize={25} />,
    );
    expect(screen.queryByRole('navigation', { name: /pagination/ })).toBeNull();
    expect(screen.getByText('9 W')).toBeInTheDocument();
  });

  it('exports RFC-4180 escaped CSV across all samples', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('GPU, "0"\nline2')).toBe('"GPU, ""0""\nline2"');

    const t0 = new Date(2026, 0, 1, 10, 0, 0).getTime() / 1000;
    const csv = buildChartCsv(
      [t0, t0 + 60],
      [{ label: 'Node, "A"', values: [42.5, null] }],
    );
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('Timestamp,Time,"Node, ""A"""');
    expect(lines[1]).toContain(',42.5');
    expect(lines[2]).toMatch(/,$/);

    const createUrl = vi.fn(() => 'blob:mock-csv');
    const revokeUrl = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    render(
      <ChartDataTable
        caption="Export test"
        ts={[t0, t0 + 60]}
        series={[{ label: 'GPU, "0"', values: [50, 60] }]}
        format={(n) => `${n}%`}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
    vi.unstubAllGlobals();
  });
});
