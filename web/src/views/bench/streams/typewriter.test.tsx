import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REVEAL_MS, useTypewriter } from './typewriter';

function Preview({ text, added = 0, id = 'first' }: { text: string; added?: number; id?: string }) {
  return <span ref={useTypewriter(text, added, id, true, 8)} />;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

it('batches preview writes after the reveal, including appends longer than the visible tail', () => {
  const view = render(<Preview text="previous" />);
  const text = () => view.container.textContent;
  view.rerender(<Preview text="previous0123456789" added={10} />);
  advance(64);
  expect(text()).toBe('previous');
  advance(48);
  expect(text()).toBe('evious01');
  view.rerender(<Preview text="previous0123456789🌱" added={2} />);
  expect(text()).toBe('evious01');
  advance(REVEAL_MS + 16);
  expect(text()).toBe('456789🌱');
  view.rerender(<Preview text="next" id="second" added={4} />);
  expect(text()).toBe('');
  advance(REVEAL_MS + 16);
  expect(text()).toBe('next');
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('settles the newest preview immediately on hide and never replays a backlog', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const view = render(<Preview text="a" />);
  view.rerender(<Preview text="abcdefghij" added={9} />);
  hidden.mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(view.container.textContent).toBe('cdefghij');
  expect(vi.getTimerCount()).toBe(0);
  view.rerender(<Preview text="abcdefghijk" added={1} />);
  hidden.mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  advance(REVEAL_MS);
  expect(view.container.textContent).toBe('defghijk');
  view.rerender(<Preview text="abcdefghijkl" added={1} />);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
