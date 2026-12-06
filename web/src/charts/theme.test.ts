import { act, renderHook } from '@testing-library/react';
import {
  axisLabels,
  crispOffset,
  heatColor,
  heatLut,
  readChartTheme,
  seriesDash,
  seriesNeedsMarkers,
  useThemeVersion,
} from './theme';
import { formatBitrate, formatBytes, formatWatts } from '../lib/format';

describe('axisLabels', () => {
  it('drops a trailing .0 when every tick is whole, with one unit throughout', () => {
    expect(axisLabels([0, 20, 40], formatWatts)).toEqual(['0\u00a0W', '20\u00a0W', '40\u00a0W']);
    expect(axisLabels([0, 32, 64, 96].map((g) => g * 1024 ** 3), formatBytes)).toEqual(['0\u00a0GiB', '32\u00a0GiB', '64\u00a0GiB', '96\u00a0GiB']);
    expect(axisLabels([0, 40e9, 80e9, 120e9, 160e9].map((b) => b / 8), formatBitrate)).toEqual(['0\u00a0Gb/s', '40\u00a0Gb/s', '80\u00a0Gb/s', '120\u00a0Gb/s', '160\u00a0Gb/s']);
  });

  it('keeps the same decimals on every tick when one needs them', () => {
    const ghz = (mhz: number) => `${(mhz / 1000).toFixed(2)}\u00a0GHz`;
    expect(axisLabels([0, 250, 500, 750, 1000], ghz)).toEqual(['0\u00a0GHz', '0.25\u00a0GHz', '0.50\u00a0GHz', '0.75\u00a0GHz', '1.00\u00a0GHz']);
    expect(axisLabels([4e6, 8e6, 12e6].map((b) => b / 8), formatBitrate)).toEqual(['4\u00a0Mb/s', '8\u00a0Mb/s', '12\u00a0Mb/s']);
  });

  it('leaves ticks that span units, or do not parse, as the formatter wrote them, and blanks repeats', () => {
    expect(axisLabels([0, 600e6 / 8, 1.2e9 / 8], formatBitrate)).toEqual(['0\u00a0b/s', '600\u00a0Mb/s', '1.20\u00a0Gb/s']);
    expect(axisLabels([69.6, 70.1, 70.4], (n) => `${n.toFixed(0)} °C`)).toEqual(['70 °C', '', '']);
    expect(axisLabels([1, 2], (n) => (n > 1 ? 'high' : 'low'))).toEqual(['low', 'high']);
  });
});

describe('heatColor (OKLab)', () => {
  const stops = ['#000000', '#333333', '#666666', '#999999', '#ffffff'];
  it('hits the stops exactly and interpolates perceptually in OKLab between them', () => {
    expect(heatColor(stops, 0)).toBe('rgb(0, 0, 0)');
    expect(heatColor(stops, 0.2)).toBe('rgb(51, 51, 51)');
    expect(heatColor(stops, 1)).toBe('rgb(255, 255, 255)');
    // OKLab perceptual midpoint between #000000 and #333333 is much darker than sRGB midpoint rgb(26, 26, 26)
    const mid = heatColor(stops, 0.1);
    expect(mid).not.toBe('rgb(26, 26, 26)');
    const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(mid);
    const val = Number(m?.[1]);
    expect(val).toBeGreaterThan(0);
    expect(val).toBeLessThan(20);
  });

  it('keeps chromatic saturation across OKLab ramps and parses rgb() stops', () => {
    const chroma = heatColor(['rgb(255, 0, 0)', 'rgb(0, 255, 0)', '#0000ff', '#0000ff', '#0000ff'], 0.1);
    const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(chroma);
    expect(Number(m?.[1])).toBeGreaterThan(180);
    expect(Number(m?.[2])).toBeGreaterThan(150);
  });

  it('clamps out-of-range and non-finite values', () => {
    expect(heatColor(stops, -1)).toBe('rgb(0, 0, 0)');
    expect(heatColor(stops, 2)).toBe('rgb(255, 255, 255)');
    expect(heatColor(stops, Number.NaN)).toBe('rgb(0, 0, 0)');
  });
});

describe('heatLut', () => {
  it('holds heatColor at every whole percent and is computed once per palette', () => {
    const stops = ['#000000', '#333333', '#666666', '#999999', '#ffffff'];
    const lut = heatLut(stops);
    expect(lut).toHaveLength(101);
    expect(lut[20]).toBe(heatColor(stops, 0.2));
    expect(lut[100]).toBe('rgb(255, 255, 255)');
    expect(heatLut(stops)).toBe(lut);
  });
});

describe('readChartTheme', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    vi.unstubAllGlobals();
  });

  it('provides light-theme fallback colours when data-theme="light" (never dark hexes)', () => {
    document.documentElement.setAttribute('data-theme', 'light');
    const light = readChartTheme();
    expect(light.surface).toBe('#ffffff');
    expect(light.text).toBe('#15171c');
    expect(light.axis).toBe('#686c76');
    expect(light.series[0]).toBe('#4459e0');
    expect(light.heat[0]).toBe('#dde2fa');
    expect(light.stale).toBe('#757a84');
    expect(light.staleText).toBe('#585d66');
    expect(light.forcedColors).toBe(false);
    expect([light.surface, light.text, ...light.series, ...light.heat]).not.toContain('#222');
    expect([light.surface, light.text, ...light.series, ...light.heat]).not.toContain('#eee');
    expect([light.surface, light.text, ...light.series, ...light.heat]).not.toContain('#7286ff');
  });

  it('adapts chart palette and reacts to media changes in forced-colors: active', () => {
    const listeners = new Map<string, Set<() => void>>();
    let forced = true;
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('forced-colors') ? forced : false,
      media: query,
      addEventListener: (_: string, cb: () => void) => {
        let set = listeners.get(query);
        if (!set) listeners.set(query, (set = new Set()));
        set.add(cb);
      },
      removeEventListener: (_: string, cb: () => void) => {
        listeners.get(query)?.delete(cb);
      },
    }));

    const { result, unmount } = renderHook(() => useThemeVersion());
    const v0 = result.current;
    const fcTheme = readChartTheme();
    expect(fcTheme.forcedColors).toBe(true);
    expect(fcTheme.text).toBe(fcTheme.axis);
    expect(fcTheme.heat).toHaveLength(5);

    forced = false;
    act(() => {
      listeners.get('(forced-colors: active)')?.forEach((cb) => { cb(); });
    });
    expect(result.current).toBeGreaterThan(v0);
    expect(readChartTheme().forcedColors).toBe(false);
    unmount();
  });
});

describe('CVD series styling & DPR crispness', () => {
  it('assigns distinct dash patterns for > 3 series, --gpu-8+, and forced-colors', () => {
    expect(seriesDash(0, 2)).toEqual([]);
    expect(seriesDash(1, 2)).toEqual([]);
    expect(seriesDash(0, 4)).toEqual([]);
    expect(seriesDash(1, 4)).toEqual([6, 4]);
    expect(seriesDash(2, 4)).toEqual([2, 3]);
    expect(seriesDash(3, 4)).toEqual([8, 3, 2, 3]);
    expect(seriesDash(0, 2, 8)).toEqual([6, 4]);
    expect(seriesDash(1, 2, 9)).toEqual([2, 3]);
    expect(seriesDash(1, 2, null, true)).toEqual([6, 4]);
    expect(seriesNeedsMarkers(4, 6)).toBe(true);
    expect(seriesNeedsMarkers(1, 6)).toBe(false);
  });

  it('applies +0.5 offset only when rounded DPR is odd', () => {
    expect(crispOffset(1)).toBe(0.5);
    expect(crispOffset(2)).toBe(0);
    expect(crispOffset(3)).toBe(0.5);
    expect(crispOffset(1.5)).toBe(0);
  });
});
