// Chart theming from CSS custom properties, so charts follow the active theme (and re-theme when it changes).
import { useSyncExternalStore } from 'react';

export interface ChartTheme {
  grid: string;
  axis: string;
  text: string;
  separator: string;
  border: string;
  surface: string;
  /** Series colours: accent first, then restrained neutrals. Status colours are only for thresholds. */
  series: string[];
  /** One colour per GPU index (--gpu-0..7); see gpuColor. */
  gpuColors: string[];
  /** Sequential ramp stops (--heat-0..4) at HEAT_STOPS: one hue, lightness ordered by value. */
  heat: string[];
  warn: string;
  crit: string;
  /** Stale chart stroke & text colours (>= 3:1 / >= 4.5:1 without CSS opacity dimming). */
  stale: string;
  staleText: string;
  forcedColors: boolean;
  /** `500 <fontPx>px <family>`: 11 px at the default 16 px root, scaled with the user's font size. */
  font: string;
  fontPx: number;
  fontFamily: string;
}

// Reading the theme means getComputedStyle on <html>, which forces a style recalc when anything is dirty (and the
// overview's animations keep style dirty). Sparklines and heatmaps draw every tick, so the values are cached: re-read
// at once when the theme attributes, forced-colors, DPR, or colour scheme change, otherwise at most every few seconds
// (which also picks up a changed font size).
const THEME_TTL_MS = 5000;
let themeCache: { key: string; at: number; theme: ChartTheme } | null = null;
let scaleCache: { at: number; scale: number } | null = null;

function isLightTheme(): boolean {
  return typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light';
}

function isForcedColors(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(forced-colors: active)').matches;
}

function currentDpr(): number {
  return typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
}

function themeKey(): string {
  const el = document.documentElement;
  const dark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : false;
  return `${el.getAttribute('data-theme') ?? ''}|${el.getAttribute('data-reduce-transparency') ?? ''}|${String(dark)}|${String(isForcedColors())}|${String(currentDpr())}`;
}

/** Root font size relative to the 16 px default, so canvas text follows the user's font scaling. */
export function fontScale(): number {
  const now = performance.now();
  if (scaleCache && now - scaleCache.at < THEME_TTL_MS) return scaleCache.scale;
  const px = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const scale = Number.isFinite(px) && px > 0 ? px / 16 : 1;
  scaleCache = { at: now, scale };
  return scale;
}

/** Chart colours and fonts from the active theme (cached; see above). */
export function readChartTheme(): ChartTheme {
  const key = themeKey();
  const now = performance.now();
  if (themeCache?.key === key && now - themeCache.at < THEME_TTL_MS) return themeCache.theme;
  const theme = computeChartTheme();
  themeCache = { key, at: now, theme };
  return theme;
}

/** Half-pixel offset for 1 px strokes: only needed when devicePixelRatio rounds to an odd integer (1x, 3x). */
export function crispOffset(dpr = currentDpr()): number {
  return Math.round(dpr) % 2 === 1 ? 0.5 : 0;
}

const DARK_FALLBACK = {
  grid: 'rgba(255, 255, 255, 0.06)',
  axis: '#8b8f99',
  text: '#f3f4f6',
  separator: 'rgba(255, 255, 255, 0.14)',
  border: 'rgba(255, 255, 255, 0.36)',
  surface: '#1e1f25',
  series: ['#7286ff', '#c5c9d2', '#7c8190', '#d888d0'],
  gpuColors: ['#0365fd', '#0fa974', '#c116bb', '#a47de3', '#995577', '#44bbdd', '#aa8800', '#ccccff'],
  heat: ['#272b4f', '#4b5ed8', '#7b8dff', '#abb7ff', '#e0e4ff'],
  warn: '#f2b440',
  crit: '#ff645b',
  stale: '#888d98',
  staleText: '#a9adb5',
};

const LIGHT_FALLBACK = {
  grid: 'rgba(20, 24, 36, 0.07)',
  axis: '#686c76',
  text: '#15171c',
  separator: 'rgba(20, 24, 36, 0.16)',
  border: 'rgba(20, 24, 36, 0.48)',
  surface: '#ffffff',
  series: ['#4459e0', '#3a3e48', '#787d87', '#9840a0'],
  gpuColors: ['#4183fa', '#03875b', '#e423dd', '#7502cd', '#773344', '#005588', '#333300', '#886699'],
  heat: ['#dde2fa', '#6a7eeb', '#4a5ee2', '#3140b6', '#1e2574'],
  warn: '#b97700',
  crit: '#d63a32',
  stale: '#757a84',
  staleText: '#585d66',
};

export const SERIES_DASHES: readonly (readonly number[])[] = [[], [6, 4], [2, 3], [8, 3, 2, 3]];
const EXTRA_GPU_DASHES: readonly (readonly number[])[] = [[6, 4], [2, 3], [8, 3, 2, 3], [10, 4, 2, 4]];

/** Dash pattern (in CSS px) so multi-series (>3), --gpu-8+, and forced-colors charts never rely on hue alone. */
export function seriesDash(index: number, totalSeries: number, gpu?: number | null, forcedColors = false): number[] {
  if (gpu != null && gpu >= 8) {
    const pattern = EXTRA_GPU_DASHES[(gpu - 8) % EXTRA_GPU_DASHES.length];
    return pattern ? [...pattern] : [6, 4];
  }
  if (totalSeries > 3 || (forcedColors && totalSeries > 1)) {
    const pattern = SERIES_DASHES[index % SERIES_DASHES.length];
    return pattern ? [...pattern] : [];
  }
  return [];
}

/** Swatch variant index (0 = solid, 1..4 = dash pattern) matching `seriesDash` output for legend swatches. */
export function seriesDashVariant(dash: readonly number[]): 0 | 1 | 2 | 3 | 4 {
  if (!dash.length) return 0;
  if (dash[0] === 6) return 1;
  if (dash[0] === 2) return 2;
  if (dash[0] === 8) return 3;
  return 4;
}

/** Whether to show sparse point markers to disambiguate series once dash patterns wrap (>= 4 series). */
export function seriesNeedsMarkers(index: number, totalSeries: number, gpu?: number | null): boolean {
  return (totalSeries > 4 && index >= 4) || (gpu != null && gpu >= 12);
}

/** CSS colour of GPU `index`: GPUs 0 to 7 each have their own palette slot. GPUs 8 and up all share the neutral axis
 *  colour rather than reuse a slot, so a hue never stands for two GPUs; past the eighth, the label names the GPU. */
export const gpuColor = (index: number) => (index >= 0 && index < DARK_FALLBACK.gpuColors.length ? `var(--gpu-${index})` : 'var(--chart-axis)');

function resolveSystemColors(light: boolean): { canvasText: string; highlight: string; canvas: string; grayText: string; linkText: string } {
  const defaults = light
    ? { canvasText: '#000000', highlight: '#0000cc', canvas: '#ffffff', grayText: '#595959', linkText: '#0000ee' }
    : { canvasText: '#ffffff', highlight: '#1aebff', canvas: '#000000', grayText: '#a6a6a6', linkText: '#ffff00' };
  if (typeof document === 'undefined') return defaults;
  const host = document.documentElement;
  const keywords = [
    ['canvasText', 'CanvasText'],
    ['highlight', 'Highlight'],
    ['canvas', 'Canvas'],
    ['grayText', 'GrayText'],
    ['linkText', 'LinkText'],
  ] as const;
  const probes = keywords.map(([key, kw]) => {
    const el = document.createElement('span');
    el.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:${kw}`;
    host.appendChild(el);
    return { key, el };
  });
  const out = { ...defaults };
  for (const { key, el } of probes) {
    const c = getComputedStyle(el).color.trim();
    if (/^(rgb|rgba|#)/i.test(c)) out[key] = c;
  }
  for (const { el } of probes) el.remove();
  return out;
}

function computeChartTheme(): ChartTheme {
  const light = isLightTheme();
  const fb = light ? LIGHT_FALLBACK : DARK_FALLBACK;
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const fontPx = Math.round(11 * fontScale());
  const fontFamily = v('--font-sans', 'system-ui, sans-serif');
  const font = `500 ${fontPx}px ${fontFamily}`;
  const forced = isForcedColors();
  if (forced) {
    const sys = resolveSystemColors(light);
    const fcSeries = [sys.highlight, sys.canvasText, sys.linkText, sys.grayText];
    return {
      grid: withAlpha(sys.grayText, 0.45),
      axis: sys.canvasText,
      text: sys.canvasText,
      separator: sys.canvasText,
      border: sys.canvasText,
      surface: sys.canvas,
      series: fcSeries,
      gpuColors: [...fcSeries, ...fcSeries],
      heat: [sys.canvas, sys.grayText, sys.highlight, sys.linkText, sys.canvasText],
      warn: sys.highlight,
      crit: sys.canvasText,
      stale: sys.grayText,
      staleText: sys.grayText,
      forcedColors: true,
      font,
      fontPx,
      fontFamily,
    };
  }
  return {
    grid: v('--chart-grid', fb.grid),
    axis: v('--chart-axis', fb.axis),
    text: v('--text-1', fb.text),
    separator: v('--separator-strong', fb.separator),
    border: v('--control-border', fb.border),
    surface: v('--surface-3', fb.surface),
    series: fb.series.map((f, i) => v(`--chart-${i + 1}`, f)),
    gpuColors: fb.gpuColors.map((f, i) => v(`--gpu-${i}`, f)),
    heat: fb.heat.map((f, i) => v(`--heat-${i}`, f)),
    warn: v('--warn', fb.warn),
    crit: v('--crit', fb.crit),
    stale: v('--chart-stale', fb.stale),
    staleText: v('--chart-stale-text', fb.staleText),
    forcedColors: false,
    font,
    fontPx,
    fontFamily,
  };
}

/** '#rrggbb' or 'rgb(a)(...)' with a new alpha. */
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex?.[1]) {
    const n = parseInt(hex[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(color.trim());
  if (m?.[1]) {
    const [r, g, b] = m[1].split(',').map((x) => x.trim());
    return `rgba(${r ?? 0}, ${g ?? 0}, ${b ?? 0}, ${alpha})`;
  }
  return color;
}

/** Positions (0..1) of the --heat-N stops; denser at the low end so 20 % already clears 3:1 against the panel. */
export const HEAT_STOPS = [0, 0.2, 0.45, 0.7, 1] as const;

function parseRgb(c: string | undefined): [number, number, number] {
  const s = c?.trim() ?? '';
  const hex = /^#([0-9a-f]{6})$/i.exec(s);
  if (hex?.[1]) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m?.[1]) {
    const [r = 128, g = 128, b = 128] = m[1].split(',').map((x) => Math.round(parseFloat(x) || 0));
    return [r, g, b];
  }
  return [128, 128, 128];
}

function srgbToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const clamped = Math.min(1, Math.max(0, c));
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, s)) * 255);
}

function rgbToOklab([r, g, b]: [number, number, number]): [number, number, number] {
  const R = srgbToLinear(r);
  const G = srgbToLinear(g);
  const B = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb([L, a, b]: [number, number, number]): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Colour of value `t` (0..1) on the sequential ramp: interpolated in perceptual OKLab space between neighbouring stops. */
export function heatColor(stops: readonly string[], t: number): string {
  const x = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  let k = 0;
  while (k < HEAT_STOPS.length - 2 && x > (HEAT_STOPS[k + 1] ?? 1)) k++;
  const lo = HEAT_STOPS[k] ?? 0;
  const hi = HEAT_STOPS[k + 1] ?? 1;
  const f = hi > lo ? (x - lo) / (hi - lo) : 0;
  const aRgb = parseRgb(stops[k]);
  if (f <= 0) return `rgb(${aRgb.join(', ')})`;
  const bRgb = parseRgb(stops[k + 1]);
  if (f >= 1) return `rgb(${bRgb.join(', ')})`;
  const a = rgbToOklab(aRgb);
  const b = rgbToOklab(bRgb);
  const out = oklabToRgb([
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
  ]);
  return `rgb(${out.join(', ')})`;
}

const heatLuts = new WeakMap<readonly string[], string[]>();
/**
 * heatColor at every whole percent (index 0..100), computed once per palette: the heatmap paints thousands of cells
 * per sample, and a colour string per cell (regex, parse, format) was its main cost.
 */
export function heatLut(stops: readonly string[]): readonly string[] {
  let lut = heatLuts.get(stops);
  if (!lut) {
    lut = Array.from({ length: 101 }, (_, i) => heatColor(stops, i / 100));
    heatLuts.set(stops, lut);
  }
  return lut;
}

// One MutationObserver + media listeners for the whole app: bumps version whenever theme, forced-colors, or DPR changes.
let version = 0;
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;
let envCleanups: (() => void)[] = [];
let dprCleanup: (() => void) | null = null;

function bumpVersion() {
  themeCache = null;
  scaleCache = null;
  version++;
  listeners.forEach((l) => { l(); });
}

function watchMedia(query: string, onChange: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => undefined;
  const mql = matchMedia(query);
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', onChange);
    return () => { mql.removeEventListener('change', onChange); };
  }
  return () => undefined;
}

function armDprWatcher() {
  dprCleanup?.();
  const dpr = currentDpr();
  dprCleanup = watchMedia(`(resolution: ${dpr}dppx)`, () => {
    armDprWatcher();
    bumpVersion();
  });
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (!observer && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(bumpVersion);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-reduce-transparency'] });
    envCleanups = [
      watchMedia('(forced-colors: active)', bumpVersion),
      watchMedia('(prefers-color-scheme: dark)', bumpVersion),
    ];
    armDprWatcher();
  }
  return () => {
    listeners.delete(cb);
    if (!listeners.size) {
      observer?.disconnect();
      observer = null;
      envCleanups.forEach((fn) => { fn(); });
      envCleanups = [];
      dprCleanup?.();
      dprCleanup = null;
    }
  };
}

/** A number that changes whenever the theme changes (use as an effect dependency to re-theme). */
export function useThemeVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** Size a canvas for its CSS box at the current devicePixelRatio and return a context in CSS pixels. */
export function setupCanvas(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

/** Summary used in aria-labels: latest / min / max over the provided values (nulls ignored). */
export function summarize(values: ArrayLike<number | null>): { latest: number | null; min: number | null; max: number | null } {
  let min: number | null = null;
  let max: number | null = null;
  let latest: number | null = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || Number.isNaN(v)) continue;
    latest = v;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
  }
  return { latest, min, max };
}

/** Y-axis steps for byte values: powers of two of KiB/MiB/GiB, so ticks read "32 GiB", "64 GiB" rather than
 *  decimal steps rendered in binary units ("93.1 GiB"). Pass as a chart's `yIncrs`. */
export const BYTE_INCRS: readonly number[] = [10, 20, 30].flatMap((p) => [1, 2, 4, 8, 16, 32, 64, 128, 256, 512].map((m) => m * 2 ** p));

const LABEL_RE = /^(-?\d+(?:\.\d+)?)(\s*)(.*)$/;

/** Fewest decimals (0..3) that write `v` exactly. */
function decimalsFor(v: number): number {
  for (let d = 0; d < 3; d++) if (Math.abs(Number(v.toFixed(d)) - v) < 1e-9 * Math.max(1, Math.abs(v))) return d;
  return 3;
}

/**
 * Y-axis tick labels that read as one scale: every tick in the same unit (the zero tick too: "0 GiB", not "0 B"),
 * the same number of decimals on every tick, and no trailing ".0" when all ticks are whole ("0 W, 20 W, 40 W").
 * Labels that do not parse as "<number><unit>", or whose non-zero ticks span units, keep the formatter's text.
 * Repeats are blanked: a narrow range formatted to whole units would otherwise read "69 °C, 70 °C, 70 °C".
 */
export function axisLabels(splits: readonly number[], format: (n: number) => string): string[] {
  let labels = splits.map((v) => format(v));
  const parsed = labels.map((t) => LABEL_RE.exec(t));
  if (parsed.every(Boolean)) {
    const parts = parsed.map((m) => ({ num: Number(m?.[1]), sep: m?.[2] ?? '', unit: m?.[3] ?? '' }));
    const nonZero = parts.filter((p) => p.num !== 0);
    const unit = nonZero[0]?.unit;
    if (unit !== undefined && nonZero.every((p) => p.unit === unit)) {
      const sep = nonZero[0]?.sep ?? '';
      const d = Math.max(0, ...nonZero.map((p) => decimalsFor(p.num)));
      labels = parts.map((p) => `${p.num.toFixed(p.num === 0 ? 0 : d)}${sep}${unit}`);
    }
  }
  let prev: string | null = null;
  return labels.map((t) => {
    const out = t === prev ? '' : t;
    prev = t;
    return out;
  });
}
