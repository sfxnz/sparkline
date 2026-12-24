import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RunChart } from './RunChart';

const setData = vi.fn();
const setSize = vi.fn();
vi.mock('uplot', () => ({
  default: class {
    static fmtDate = () => () => '';
    cursor = { idx: null };
    setData = setData;
    setSize = setSize;
    destroy() {}
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  setData.mockClear();
  setSize.mockClear();
});

it('ignores pending resize callbacks after the plot is replaced or removed', () => {
  const callbacks: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  const plot = (height: number) => (
    <RunChart title="Power" ts={[1]} series={[{ label: 'spark1', values: [10] }]} format={String} height={height} />
  );
  const view = render(plot(120));
  const host = screen.getByRole('img');
  Object.defineProperty(host, 'clientWidth', { value: 350, configurable: true });
  callbacks[0]?.();
  expect(setSize).toHaveBeenCalledExactlyOnceWith({ width: 350, height: 120 });
  view.rerender(plot(160));
  expect(callbacks).toHaveLength(2);
  Object.defineProperty(host, 'clientWidth', { value: 500 });
  callbacks[0]?.();
  view.unmount();
  callbacks[1]?.();
  expect(setSize).toHaveBeenCalledTimes(1);
});

it('draws a new start marker immediately even when the samples and range stay the same', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const props = { title: 'Power', ts: [1], series: [{ label: 'spark1', values: [10] }], format: String };
  const view = render(<RunChart {...props} />);
  setData.mockClear();
  view.rerender(<RunChart {...props} />);
  expect(setData).not.toHaveBeenCalled();
  view.rerender(<RunChart {...props} markers={[{ ts: 1, label: 'Start' }]} />);
  expect(screen.getByRole('img', { name: /Markers: Start/ })).toBeInTheDocument();
  expect(setData).toHaveBeenCalledExactlyOnceWith([[1], [10]], true);
});

it('keeps offscreen summaries and legends live, then draws the latest sample once on return', () => {
  let intersect!: (visible: boolean) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = (visible) => { callback([{ isIntersecting: visible }]); };
    }
    observe() {}
    disconnect = disconnect;
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const plot = (value: number) => (
    <RunChart title="Power" ts={[1]} series={[{ label: 'spark1', values: [value] }]} format={(v) => `${v} W`} />
  );
  const view = render(plot(10));
  expect(setData).toHaveBeenLastCalledWith([[1], [10]], true);
  setData.mockClear();
  act(() => { intersect(false); });
  view.rerender(plot(11));
  view.rerender(plot(12));
  expect(screen.getByRole('img', { name: /spark1 latest 12 W/ })).toBeInTheDocument();
  expect(screen.getByText('12 W')).toBeInTheDocument();
  expect(setData).not.toHaveBeenCalled();
  act(() => { intersect(true); intersect(true); });
  expect(setData).toHaveBeenCalledExactlyOnceWith([[1], [12]], true);
  view.unmount();
  expect(disconnect).toHaveBeenCalled();
  act(() => { intersect(false); intersect(true); });
  expect(setData).toHaveBeenCalledTimes(1);
});
