// Shareable summary card: drawn to a canvas at 2x in the current theme's colours, previewed in a dialog, saved as a
// PNG or copied to the clipboard (where the browser allows images on the clipboard).
import { Check, Copy, Download, ExternalLink } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useThemeVersion } from '../../charts/theme';
import { Button } from '../../design/components/Button';
import { Dialog } from '../../design/components/Dialog';
import { ProblemState } from '../../design/components/ProblemState';
import { Select } from '../../design/components/Select';
import { useCopy } from '../../design/copy';
import type { BenchRun, BenchSpec } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import {
  formatDateTime,
  MODELLED_MARK,
  modelledNote,
  modelledOn,
  modelledResults,
  resultDelta,
  runFacts,
  safeIsoTime,
  signedFormat,
  unitText,
} from './model';
import { extractLadderCard, type LadderCardData } from './ladderModel';
import { shareClient, shareSummary } from './shareSummary';
import { DEFAULT_CAPACITY_TARGETS, useCapacityTargets } from './streams/capacityTargets';

export const CARD_W = 600;
export const CARD_H = 340;
export const LADDER_CARD_W = 780;
const SCALE = 2;
const panelHeight = (lines: string[]) => lines.length ? 28 + 22 * lines.length : 0;

function ladderCardHeight(card: LadderCardData): number {
  const rowCount = Math.max(1, card.rows.length);
  const rowsH = rowCount * 60 + Math.max(0, rowCount - 1) * 8;
  const railH = card.rail.length ? 24 : 0;
  return 236 + rowsH + railH;
}

export function shareCardDimensions(
  run: BenchRun,
  spec: BenchSpec | undefined,
  summary = shareSummary(run, spec, DEFAULT_CAPACITY_TARGETS),
): { width: number; height: number } {
  const ladder = extractLadderCard(run, spec);
  if (ladder) return { width: LADDER_CARD_W, height: ladderCardHeight(ladder) };
  return { width: CARD_W, height: CARD_H + panelHeight(summary.lines) };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

const BRAND_ACCENTS = ['#818cf8', '#d6c7b2', '#a5b4fc', '#34d399'] as const;

function maybeGradient(g: unknown): CanvasGradient | null {
  if (g && typeof (g as { addColorStop?: unknown }).addColorStop === 'function') {
    return g as CanvasGradient;
  }
  return null;
}

function drawBrandDarkSurface(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const bgGrad = typeof ctx.createLinearGradient === 'function' ? maybeGradient(ctx.createLinearGradient(0, 0, w, h)) : null;
  if (bgGrad) {
    bgGrad.addColorStop(0, '#0b0d12');
    bgGrad.addColorStop(0.52, '#111521');
    bgGrad.addColorStop(1, '#171422');
    ctx.fillStyle = bgGrad;
  } else {
    ctx.fillStyle = '#0b0d12';
  }
  ctx.fillRect(0, 0, w, h);

  // Subtle 40x40 obsidian grid.
  ctx.save();
  ctx.strokeStyle = 'rgba(231,229,228,0.045)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let gx = 40; gx < w; gx += 40) {
    ctx.moveTo(gx + 0.5, 0);
    ctx.lineTo(gx + 0.5, h);
  }
  for (let gy = 40; gy < h; gy += 40) {
    ctx.moveTo(0, gy + 0.5);
    ctx.lineTo(w, gy + 0.5);
  }
  ctx.stroke();
  ctx.restore();

  // Dual radial glows: indigo top-left, warm stone top-right.
  if (typeof ctx.createRadialGradient === 'function') {
    const g1 = maybeGradient(ctx.createRadialGradient(w * 0.1, -16, 10, w * 0.1, -16, 440));
    if (g1) {
      g1.addColorStop(0, 'rgba(99,102,241,0.28)');
      g1.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g1;
      ctx.fillRect(0, 0, w, h);
    }

    const g2 = maybeGradient(ctx.createRadialGradient(w * 0.92, -16, 10, w * 0.92, -16, 360));
    if (g2) {
      g2.addColorStop(0, 'rgba(214,199,178,0.14)');
      g2.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g2;
      ctx.fillRect(0, 0, w, h);
    }
  }

  // Subtle cubic Bezier telemetry waves in the header/background.
  if (typeof ctx.bezierCurveTo === 'function') {
    ctx.save();
    ctx.lineCap = 'round';
    const wave1 = typeof ctx.createLinearGradient === 'function' ? maybeGradient(ctx.createLinearGradient(0, 0, w, 0)) : null;
    if (wave1) {
      wave1.addColorStop(0, 'rgba(129,140,248,0.18)');
      wave1.addColorStop(1, 'rgba(214,199,178,0.18)');
      ctx.strokeStyle = wave1;
    } else {
      ctx.strokeStyle = 'rgba(129,140,248,0.18)';
    }
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, 108);
    ctx.bezierCurveTo(w * 0.25, 76, w * 0.52, 134, w, 86);
    ctx.stroke();

    const wave2 = typeof ctx.createLinearGradient === 'function' ? maybeGradient(ctx.createLinearGradient(0, 0, w, 0)) : null;
    if (wave2) {
      wave2.addColorStop(0, 'rgba(99,102,241,0.12)');
      wave2.addColorStop(1, 'rgba(165,180,252,0.12)');
      ctx.strokeStyle = wave2;
    } else {
      ctx.strokeStyle = 'rgba(99,102,241,0.12)';
    }
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(0, 122);
    ctx.bezierCurveTo(w * 0.3, 146, w * 0.65, 92, w, 114);
    ctx.stroke();
    ctx.restore();
  }
}

function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}

/** Up to two lines that fit `max` (words wrap; only a second line that still overflows gets an ellipsis). */
function wrap2(ctx: CanvasRenderingContext2D, text: string, max: number): string[] {
  if (ctx.measureText(text).width <= max) return [text];
  const words = text.split(' ');
  let first = '';
  while (words.length && ctx.measureText(first ? `${first} ${words[0] ?? ''}` : (words[0] ?? '')).width <= max) first = first ? `${first} ${words.shift() ?? ''}` : (words.shift() ?? '');
  if (!first) return [fit(ctx, text, max)];
  return [first, fit(ctx, words.join(' '), max)].filter(Boolean);
}

function drawLadderShareCard(canvas: HTMLCanvasElement, card: LadderCardData): boolean {
  const light = document.documentElement.dataset.theme === 'light';
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  const font = v('--font-sans', 'system-ui, -apple-system, sans-serif');
  const mono = v('--font-mono', 'ui-monospace, SFMono-Regular, monospace');

  const c = light
    ? {
        bg: '#ffffff',
        border: 'rgba(15,23,42,0.11)',
        hairline: 'rgba(15,23,42,0.09)',
        ink: '#0f172a',
        ink2: '#475569',
        ink3: '#526075',
        accentA: '#4f46e5',
        accentMid: '#38bdf8',
        accentB: '#0891b2',
        kicker: '#3730a3',
        peakInk: '#0c5e75',
        trackBg: '#f8fafd',
        trackBorder: 'rgba(15,23,42,0.085)',
        washA: 'rgba(79,70,229,0.06)',
        washB: 'rgba(8,145,178,0.14)',
        peakWashA: 'rgba(79,70,229,0.10)',
        peakWashB: 'rgba(8,145,178,0.21)',
        peakBorder: 'rgba(8,145,178,0.46)',
        cursor: '#0891b2',
        cursorMid: 'rgba(8,145,178,0.28)',
        microTop: 'rgba(8,145,178,0.18)',
        microBot: 'rgba(8,145,178,0)',
        ok: '#157347',
        warn: '#92400e',
        warnBg: 'rgba(217,119,6,0.075)',
        warnBorder: 'rgba(180,83,9,0.45)',
        crit: '#b91c1c',
        critBg: 'rgba(185,28,28,0.06)',
        critBorder: 'rgba(185,28,28,0.36)',
        glowA: 'rgba(79,70,229,0.06)',
        glowB: 'rgba(8,145,178,0.055)',
      }
    : {
        bg: '#0b0d12',
        border: 'rgba(165,180,252,0.18)',
        hairline: 'rgba(165,180,252,0.12)',
        ink: '#f4f7fc',
        ink2: '#b8c0d4',
        ink3: '#8e97ad',
        accentA: '#6366f1',
        accentMid: '#818cf8',
        accentB: '#d6c7b2',
        kicker: '#c7d2fe',
        peakInk: '#d6c7b2',
        trackBg: 'rgba(17,21,33,0.72)',
        trackBorder: 'rgba(165,180,252,0.12)',
        washA: 'rgba(99,102,241,0.12)',
        washB: 'rgba(214,199,178,0.20)',
        peakWashA: 'rgba(99,102,241,0.20)',
        peakWashB: 'rgba(214,199,178,0.30)',
        peakBorder: 'rgba(129,140,248,0.52)',
        cursor: '#a5b4fc',
        cursorMid: 'rgba(165,180,252,0.34)',
        microTop: 'rgba(129,140,248,0.26)',
        microBot: 'rgba(129,140,248,0)',
        ok: '#34d399',
        warn: '#fbbf24',
        warnBg: 'rgba(245,158,11,0.085)',
        warnBorder: 'rgba(251,191,36,0.45)',
        crit: '#f87171',
        critBg: 'rgba(248,113,113,0.08)',
        critBorder: 'rgba(248,113,113,0.4)',
        glowA: 'rgba(99,102,241,0.28)',
        glowB: 'rgba(214,199,178,0.14)',
      };

  const w = LADDER_CARD_W;
  const h = ladderCardHeight(card);
  const pad = 28;
  const innerW = w - pad * 2;
  canvas.width = w * SCALE;
  canvas.height = h * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Outer poster surface + subtle ambient glows + 2.5px top accent edge.
  roundRect(ctx, 0, 0, w, h, 16);
  ctx.save();
  ctx.clip();
  if (light) {
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);
    const g1 = ctx.createRadialGradient(w * 0.08, -20, 10, w * 0.08, -20, 420);
    g1.addColorStop(0, c.glowA);
    g1.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, w, h);
    const g2 = ctx.createRadialGradient(w * 0.94, -20, 10, w * 0.94, -20, 340);
    g2.addColorStop(0, c.glowB);
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, w, h);
  } else {
    drawBrandDarkSurface(ctx, w, h);
  }
  const topGrad = ctx.createLinearGradient(0, 0, w, 0);
  topGrad.addColorStop(0, c.accentA);
  topGrad.addColorStop(0.55, c.accentMid);
  topGrad.addColorStop(1, c.accentB);
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, w, 2.5);
  ctx.restore();
  ctx.strokeStyle = c.border;
  ctx.lineWidth = 1;
  roundRect(ctx, 0.5, 0.5, w - 1, h - 1, 16);
  ctx.stroke();

  // 1. Asymmetric Editorial Header (left: emblem + Sparkline | CATEGORY + model + meta).
  const topY = 24;
  roundRect(ctx, pad, topY, 22, 22, 6);
  ctx.fillStyle = c.accentA;
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.9;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  const s = 22 / 32;
  [[6.5, 19.5], [10.7, 19.5], [13.3, 12], [17.5, 24.5], [20.6, 15.3], [22.2, 19.5], [25.5, 19.5]].forEach(([x = 0, y = 0], i) => {
    const px = pad + x * s;
    const py = topY + y * s;
    if (i) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  });
  ctx.stroke();

  let lx = pad + 30;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = c.ink;
  ctx.font = `700 13.5px ${font}`;
  ctx.fillText('Sparkline', lx, topY + 11);
  lx += ctx.measureText('Sparkline').width + 10;

  ctx.strokeStyle = c.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(lx, topY + 5);
  ctx.lineTo(lx, topY + 17);
  ctx.stroke();
  lx += 10;

  ctx.font = `650 10.5px ${mono}`;
  if (light) {
    ctx.fillStyle = c.kicker;
    ctx.fillText(card.categoryLabel, lx, topY + 11);
    lx += ctx.measureText(card.categoryLabel).width + 10;
  } else {
    const pillText = card.categoryLabel.toUpperCase();
    const pillW = ctx.measureText(pillText).width + 16;
    const pillH = 20;
    const pillY = topY + 1;
    roundRect(ctx, lx, pillY, pillW, pillH, 10);
    ctx.fillStyle = '#1e1b4b';
    ctx.fill();
    ctx.strokeStyle = 'rgba(99,102,241,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#c7d2fe';
    ctx.fillText(pillText, lx + 8, topY + 11);
    lx += pillW + 10;
  }

  if (card.simulated) {
    ctx.fillStyle = c.warn;
    ctx.font = `650 10px ${mono}`;
    ctx.fillText('SIMULATED', lx, topY + 11);
  }

  // Right top: cluster signature · ● STATUS
  const statusColor = card.status === 'succeeded' ? c.ok : card.status === 'failed' ? c.crit : card.status === 'cancelled' ? c.ink3 : c.kicker;
  ctx.font = `700 10.5px ${mono}`;
  const statusW = ctx.measureText(card.statusLabel).width;
  ctx.textAlign = 'right';
  ctx.fillStyle = statusColor;
  ctx.fillText(card.statusLabel, w - pad, topY + 11);
  const dotX = w - pad - statusW - 8;
  ctx.beginPath();
  ctx.arc(dotX, topY + 11, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = c.ink2;
  ctx.font = `550 11px ${mono}`;
  ctx.fillText(`${card.clusterLabel} ·`, dotX - 8, topY + 11);
  ctx.textAlign = 'left';

  // Model title + meta line (left) and micro-sparkline + Peak readout (right).
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = c.ink;
  ctx.font = `780 28px ${font}`;
  ctx.fillText(fit(ctx, card.modelName, innerW - 220), pad, 82);
  if (card.metaLine) {
    ctx.fillStyle = c.ink3;
    ctx.font = `400 11.5px ${mono}`;
    ctx.fillText(fit(ctx, card.metaLine, innerW), pad, 106);
  }

  // Right peak readout
  ctx.textAlign = 'right';
  ctx.fillStyle = c.peakInk;
  ctx.font = `780 29px ${font}`;
  const peakNumW = ctx.measureText(card.peakText).width;
  ctx.fillText(card.peakText, w - pad, 82);
  ctx.fillStyle = c.ink3;
  ctx.font = `650 9.5px ${mono}`;
  ctx.fillText(card.peakCaption, w - pad, 96);
  ctx.textAlign = 'left';

  // Micro-sparkline immediately left of peak readout.
  if (card.sparkPoints.length >= 2) {
    const mw = 78;
    const mh = 26;
    const mx = w - pad - Math.max(peakNumW, 68) - 14 - mw;
    const my = 60;
    const min = Math.min(...card.sparkPoints);
    const max = Math.max(...card.sparkPoints);
    const span = Math.max(0.08, max - min);
    const mpts = card.sparkPoints.map((val, i) => {
      const px = mx + 4 + ((mw - 8) * i) / (card.sparkPoints.length - 1);
      const norm = max - min < 0.02 ? 0.65 : 0.14 + 0.86 * ((val - min) / span);
      const py = my + 4 + (mh - 8) * (1 - norm);
      return { x: px, y: py };
    });
    const first = mpts[0];
    const last = mpts[mpts.length - 1];
    if (first && last) {
      const areaG = ctx.createLinearGradient(0, my, 0, my + mh);
      areaG.addColorStop(0, c.microTop);
      areaG.addColorStop(1, c.microBot);
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < mpts.length; i++) {
        const pt = mpts[i];
        if (pt) ctx.lineTo(pt.x, pt.y);
      }
      ctx.lineTo(last.x, my + mh);
      ctx.lineTo(first.x, my + mh);
      ctx.closePath();
      ctx.fillStyle = areaG;
      ctx.fill();

      const strokeG = ctx.createLinearGradient(mx, 0, mx + mw, 0);
      strokeG.addColorStop(0, c.accentA);
      strokeG.addColorStop(1, c.accentB);
      ctx.strokeStyle = strokeG;
      ctx.lineWidth = 2.1;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < mpts.length; i++) {
        const pt = mpts[i];
        if (pt) ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();

      ctx.fillStyle = c.accentB;
      ctx.globalAlpha = 0.22;
      ctx.beginPath();
      ctx.arc(last.x, last.y, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(last.x, last.y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 2. Oscilloscope Meter Rows
  const headY = 128;
  const colPrimR = w - pad - 148;
  const colSecR = w - pad - 18;
  ctx.fillStyle = c.ink3;
  ctx.font = `650 10px ${mono}`;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(card.columns[0], pad + 18, headY);
  ctx.textAlign = 'right';
  ctx.fillText(card.columns[1], colPrimR, headY);
  ctx.fillText(card.columns[2], colSecR, headY);
  ctx.textAlign = 'left';

  let ry = headY + 10;
  const rowH = 60;
  const rowGap = 8;

  for (let rowIdx = 0; rowIdx < card.rows.length; rowIdx++) {
    const row = card.rows[rowIdx];
    if (!row) continue;
    const pct = Math.max(0, Math.min(1, row.barRatio));
    roundRect(ctx, pad, ry, innerW, rowH, 10);
    ctx.save();
    ctx.clip();
    ctx.fillStyle = row.state === 'excluded' ? c.warnBg : row.state === 'failed' ? c.critBg : c.trackBg;
    ctx.fillRect(pad, ry, innerW, rowH);

    // Proportional full-height horizontal luminance wash + 2px luminous vertical cursor tick.
    if (pct > 0 && row.state !== 'excluded' && row.state !== 'failed') {
      const fillW = innerW * pct;
      const wg = ctx.createLinearGradient(pad, 0, pad + fillW, 0);
      wg.addColorStop(0, row.isPeak ? c.peakWashA : c.washA);
      wg.addColorStop(1, row.isPeak ? c.peakWashB : c.washB);
      ctx.fillStyle = wg;
      ctx.fillRect(pad, ry, fillW, rowH);

      if (pct > 0.005 && pct < 0.995) {
        const cx = pad + fillW - 1;
        const cg = ctx.createLinearGradient(0, ry + 7, 0, ry + rowH - 7);
        cg.addColorStop(0, c.cursor);
        cg.addColorStop(0.18, c.cursor);
        cg.addColorStop(0.36, c.cursorMid);
        cg.addColorStop(0.64, c.cursorMid);
        cg.addColorStop(0.82, c.cursor);
        cg.addColorStop(1, c.cursor);
        ctx.fillStyle = cg;
        roundRect(ctx, cx, ry + 7, 2, rowH - 14, 1);
        ctx.fill();
      }
    }

    // Left accent bar: cycling brand accents in dark mode, peak-only in light mode.
    if (row.isPeak) {
      const pb = ctx.createLinearGradient(0, ry, 0, ry + rowH);
      pb.addColorStop(0, c.accentB);
      pb.addColorStop(1, c.accentA);
      ctx.fillStyle = pb;
      ctx.fillRect(pad, ry, 3.5, rowH);
    } else if (!light && row.state !== 'excluded' && row.state !== 'failed') {
      ctx.fillStyle = BRAND_ACCENTS[rowIdx % BRAND_ACCENTS.length] ?? '#818cf8';
      ctx.fillRect(pad, ry, 3, rowH);
    }
    ctx.restore();

    // Row border (dashed for cache_hit / failed, crisp 1.5px accent for peak).
    ctx.save();
    if (row.state === 'excluded' || row.state === 'failed') ctx.setLineDash([4, 3]);
    ctx.strokeStyle = row.state === 'excluded'
      ? c.warnBorder
      : row.state === 'failed'
        ? c.critBorder
        : row.isPeak
          ? c.peakBorder
          : c.trackBorder;
    ctx.lineWidth = row.isPeak ? 1.5 : 1;
    roundRect(ctx, pad + 0.5, ry + 0.5, innerW - 1, rowH - 1, 10);
    ctx.stroke();
    ctx.restore();

    // Foreground typography: Left step + mono subline.
    const leftX = pad + 18;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = row.isPeak ? c.peakInk : c.ink;
    ctx.font = `760 17px ${font}`;
    ctx.fillText(row.step, leftX, ry + 27);
    if (row.subline) {
      ctx.fillStyle = c.ink2;
      ctx.font = `400 11.5px ${mono}`;
      ctx.fillText(fit(ctx, row.subline, innerW - 336), leftX, ry + 45);
    }

    // Primary metric column.
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    const cy = ry + rowH / 2 + 1;
    if (row.primaryUnit) {
      ctx.fillStyle = c.ink2;
      ctx.font = `500 11.5px ${font}`;
      const uw = ctx.measureText(row.primaryUnit).width;
      ctx.fillText(row.primaryUnit, colPrimR, cy + 4);
      ctx.fillStyle = row.isPeak ? c.peakInk : c.ink;
      ctx.font = `780 25px ${font}`;
      ctx.fillText(row.primaryText, colPrimR - uw - 5, cy);
    } else {
      ctx.fillStyle = row.state === 'excluded' ? c.warn : row.state === 'failed' ? c.crit : c.ink2;
      ctx.font = `700 13px ${mono}`;
      ctx.fillText(row.primaryText, colPrimR, cy);
    }

    // Secondary metric column.
    if (row.secondaryUnit) {
      ctx.fillStyle = c.ink2;
      ctx.font = `500 11.5px ${font}`;
      const uw = ctx.measureText(row.secondaryUnit).width;
      ctx.fillText(row.secondaryUnit, colSecR, cy + 2);
      ctx.fillStyle = c.ink;
      ctx.font = `640 16.5px ${font}`;
      ctx.fillText(row.secondaryText, colSecR - uw - 4, cy);
    } else {
      ctx.fillStyle = c.ink;
      ctx.font = `640 16.5px ${font}`;
      ctx.fillText(row.secondaryText, colSecR, cy);
    }
    ctx.textAlign = 'left';

    ry += rowH + rowGap;
  }

  // 3. Single-Line Telemetry Rail & Quiet Footer
  let footY = ry + 10;
  ctx.strokeStyle = c.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, footY + 0.5);
  ctx.lineTo(w - pad, footY + 0.5);
  ctx.stroke();
  footY += 18;

  if (card.rail.length > 0) {
    let rx = pad;
    ctx.textBaseline = 'middle';
    ctx.font = `500 11.5px ${mono}`;
    card.rail.forEach((item, idx) => {
      if (idx > 0) {
        ctx.fillStyle = c.ink3;
        ctx.fillText('·', rx, footY);
        rx += ctx.measureText('·').width + 9;
      }
      if (item.tone !== 'neutral') {
        ctx.fillStyle = item.tone === 'ok' ? c.ok : c.warn;
        ctx.beginPath();
        ctx.arc(rx + 3, footY, 2.75, 0, Math.PI * 2);
        ctx.fill();
        rx += 11;
      }
      ctx.fillStyle = item.tone === 'ok' ? c.ink : item.tone === 'warn' ? c.warn : c.ink2;
      ctx.fillText(item.label, rx, footY);
      rx += ctx.measureText(item.label).width + 9;
    });
    footY += 22;
  }

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = c.ink3;
  ctx.font = `400 11px ${font}`;
  ctx.fillText(fit(ctx, card.footnote, innerW), pad, footY + 4);

  const colophonY = h - 18;
  ctx.fillStyle = c.ink3;
  ctx.font = `550 11px ${mono}`;
  ctx.fillText('github.com/sfxnz/sparkline', pad, colophonY);
  if (card.dateIso) {
    ctx.textAlign = 'right';
    ctx.fillText(card.dateIso, w - pad, colophonY);
    ctx.textAlign = 'left';
  }
  return true;
}

export function drawShareCard(
  canvas: HTMLCanvasElement, run: BenchRun, spec: BenchSpec | undefined, regressionPct: number,
  summary = shareSummary(run, spec, DEFAULT_CAPACITY_TARGETS),
): boolean {
  const ladder = extractLadderCard(run, spec);
  if (ladder) return drawLadderShareCard(canvas, ladder);

  const light = document.documentElement.dataset.theme === 'light';
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  const font = v('--font-sans', 'system-ui, sans-serif');
  const c = light
    ? {
        bg: v('--surface-2', '#18191e'),
        glow: v('--bg-glow-1', 'rgba(98,116,255,0.16)'),
        text1: v('--text-1', '#f3f4f6'),
        text2: v('--text-2', '#a8acb5'),
        text3: v('--text-3', '#8b8f99'),
        sep: v('--separator-strong', 'rgba(255,255,255,0.14)'),
        accent: v('--accent-fill', '#4b5ee4'),
        ok: v('--ok-text', '#62db9a'),
        warn: v('--warn-text', '#f6c566'),
        crit: v('--crit-text', '#ff8c85'),
      }
    : {
        bg: '#0b0d12',
        glow: 'rgba(99,102,241,0.28)',
        text1: '#f4f7fc',
        text2: '#b8c0d4',
        text3: '#8e97ad',
        sep: 'rgba(165,180,252,0.18)',
        accent: '#6366f1',
        ok: '#34d399',
        warn: '#fbbf24',
        crit: '#f87171',
      };
  const { source, sub, workload, lines, heads } = summary;
  const offset = panelHeight(lines);
  const height = CARD_H + offset;
  canvas.width = CARD_W * SCALE;
  canvas.height = height * SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.clearRect(0, 0, CARD_W, height);

  // Surface + ambient glow + hairline.
  roundRect(ctx, 0, 0, CARD_W, height, 24);
  ctx.save();
  ctx.clip();
  if (light) {
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, CARD_W, height);
    const g = ctx.createRadialGradient(80, -40, 10, 80, -40, 420);
    g.addColorStop(0, c.glow);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, CARD_W, height);
  } else {
    drawBrandDarkSurface(ctx, CARD_W, height);
    const topGrad = typeof ctx.createLinearGradient === 'function' ? maybeGradient(ctx.createLinearGradient(0, 0, CARD_W, 0)) : null;
    if (topGrad) {
      topGrad.addColorStop(0, '#6366f1');
      topGrad.addColorStop(0.55, '#818cf8');
      topGrad.addColorStop(1, '#d6c7b2');
      ctx.fillStyle = topGrad;
    } else {
      ctx.fillStyle = '#6366f1';
    }
    ctx.fillRect(0, 0, CARD_W, 2.5);
  }
  ctx.restore();
  ctx.strokeStyle = c.sep;
  ctx.lineWidth = 1;
  roundRect(ctx, 0.5, 0.5, CARD_W - 1, height - 1, 24);
  ctx.stroke();

  const pad = 32;
  // Wordmark.
  roundRect(ctx, pad, pad, 26, 26, 8);
  ctx.fillStyle = c.accent;
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  const s = 26 / 32;
  [[7, 19.5], [11, 19.5], [13.5, 12.5], [17.5, 24.5], [20.5, 15.5], [22, 19.5], [25, 19.5]].forEach(([x = 0, y = 0], i) => {
    const px = pad + x * s;
    const py = pad + y * s;
    if (i) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  });
  ctx.stroke();
  ctx.fillStyle = c.text1;
  ctx.font = `650 15px ${font}`;
  ctx.textBaseline = 'middle';
  ctx.fillText('Sparkline', pad + 36, pad + 13);
  if (source) {
    ctx.fillStyle = c.warn;
    ctx.font = `650 13px ${font}`;
    ctx.fillText(source, pad + 132, pad + 13, 210);
  }
  ctx.fillStyle = c.text3;
  ctx.font = `500 12px ${font}`;
  ctx.textAlign = 'right';
  ctx.fillText(formatDateTime(run.finished_ts ?? run.created_ts), CARD_W - pad, pad + 13);
  ctx.textAlign = 'left';

  // Title + context.
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = c.text1;
  ctx.font = `700 26px ${font}`;
  ctx.fillText(fit(ctx, spec?.name ?? run.bench_id, workload ? 210 : CARD_W - pad * 2), pad, 104);
  ctx.fillStyle = c.text2;
  ctx.font = `400 13px ${font}`;
  if (workload) {
    ctx.textAlign = 'right';
    ctx.fillText(workload, CARD_W - pad, 103, CARD_W - pad * 2 - 220);
    ctx.textAlign = 'left';
  }
  ctx.fillText(fit(ctx, sub, CARD_W - pad * 2), pad, 126);

  // Keep the capacity verdict and the limits that produced it inseparable on the exported image.
  if (lines.length) {
    roundRect(ctx, pad, 142, CARD_W - pad * 2, offset - 8, 10);
    ctx.lineWidth = 1;
    ctx.strokeStyle = c.sep;
    ctx.stroke();
    lines.forEach((line, i) => {
      ctx.font = `${i === 0 ? '650 14' : '500 12'}px ${font}`;
      ctx.fillStyle = i === 0 ? c.text1 : c.text2;
      ctx.fillText(line, pad + 12, 167 + i * 22, CARD_W - 2 * pad - 24);
    });
  }

  // Headline results.
  ctx.save();
  ctx.translate(0, offset);
  const colW = (CARD_W - pad * 2) / Math.max(1, heads.length);
  heads.forEach((r, i) => {
    const colX = pad + i * colW;
    const cardInset = light ? 0 : 12;
    if (!light) {
      const cardW = colW - 10;
      const cardY = 148;
      const cardH = 108;
      roundRect(ctx, colX, cardY, cardW, cardH, 10);
      ctx.save();
      ctx.clip();
      ctx.fillStyle = 'rgba(17,21,33,0.72)';
      ctx.fillRect(colX, cardY, cardW, cardH);
      ctx.fillStyle = BRAND_ACCENTS[i % BRAND_ACCENTS.length] ?? '#818cf8';
      ctx.fillRect(colX, cardY, 3, cardH);
      ctx.restore();
      ctx.strokeStyle = 'rgba(165,180,252,0.14)';
      ctx.lineWidth = 1;
      roundRect(ctx, colX + 0.5, cardY + 0.5, cardW - 1, cardH - 1, 10);
      ctx.stroke();
    }
    const x = colX + cardInset;
    const innerColW = colW - cardInset - (light ? 0 : 10);
    ctx.fillStyle = c.text3;
    ctx.font = `600 11px ${font}`;
    wrap2(ctx, `${r.label}${r.node_id && run.nodes.length > 1 ? ` · ${r.node_id}` : ''}`.toUpperCase(), innerColW - 16).forEach((line, j, all) => {
      ctx.fillText(line, x, 172 - (all.length - 1 - j) * 14);
    });
    ctx.fillStyle = c.text1;
    const num = signedFormat(r)(r.value);
    const unit = `${unitText(r.unit)}${modelledOn(r.extras) ? MODELLED_MARK : ''}`;
    ctx.font = `500 15px ${font}`;
    const maxValueWidth = Math.max(48, innerColW - 18 - ctx.measureText(unit).width);
    ctx.font = `700 ${heads.length > 2 ? 36 : 44}px ${font}`;
    ctx.fillText(num, x, heads.length > 2 ? 214 : 220, maxValueWidth);
    const nw = Math.min(ctx.measureText(num).width, maxValueWidth);
    ctx.fillStyle = c.text2;
    ctx.font = `500 15px ${font}`;
    ctx.fillText(unit, x + nw + 6, heads.length > 2 ? 214 : 220, innerColW - nw - 18);
    const d = resultDelta(r, regressionPct);
    ctx.font = `600 12px ${font}`;
    if (d) {
      ctx.fillStyle = d.regression ? c.crit : d.tone === 'better' ? c.ok : d.tone === 'worse' ? c.warn : c.text2;
      const word = d.regression ? 'Regression' : d.tone === 'better' ? 'better' : d.tone === 'worse' ? 'worse' : 'same';
      ctx.fillText(fit(ctx, heads.length > 2 ? `${d.text} · ${word}` : `${d.text} vs baseline · ${word}`, innerColW - 16), x, 244);
    } else {
      ctx.fillStyle = c.text3;
      ctx.fillText(run.baseline_for ? 'Baseline run' : 'No baseline', x, 244);
    }
  });
  if (!heads.length) {
    ctx.fillStyle = c.text2;
    ctx.font = `500 15px ${font}`;
    ctx.fillText('No results', pad, 210);
  }

  const marked = modelledResults(heads);
  const rule = marked ? 268.5 : 278.5;
  const envY = marked ? 292 : 306;
  ctx.strokeStyle = c.sep;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, rule);
  ctx.lineTo(CARD_W - pad, rule);
  ctx.stroke();
  const f = runFacts(run);
  const facts = [f.gpu, f.driver ? `Driver ${f.driver}` : null, f.cuda ? `CUDA ${f.cuda}` : null].filter(Boolean).join('  ·  ');
  const env = facts && run.bench_id === 'llm-inference' ? `Client ${facts}` : facts || 'Environment not recorded';
  ctx.fillStyle = c.text2;
  ctx.font = `500 12px ${font}`;
  const runLabel = `Run ${run.id.slice(0, 8)}`;
  const available = CARD_W - pad * 2 - ctx.measureText(runLabel).width - 16;
  ctx.fillText(fit(ctx, env, available), pad, envY);
  if (marked) ctx.fillText(fit(ctx, modelledNote(marked, `figures marked ${MODELLED_MARK}`), CARD_W - pad * 2), pad, envY + 18);
  ctx.fillStyle = c.text3;
  ctx.textAlign = 'right';
  ctx.fillText(runLabel, CARD_W - pad, envY);
  ctx.restore();
  return true;
}

const canCopyImages = () => typeof ClipboardItem !== 'undefined' && 'clipboard' in navigator && typeof navigator.clipboard.write === 'function';

type CardState =
  | { status: 'loading' }
  | { status: 'ready'; url: string; blob: Blob; summary: ReturnType<typeof shareSummary> }
  | { status: 'error' };

export function ShareCardDialog({ run: original, spec, onClose }: { run: BenchRun; spec: BenchSpec | undefined; onClose: () => void }) {
  const theme = useThemeVersion();
  const [targets] = useCapacityTargets();
  const [picked, setPicked] = useState('');
  const client = original.nodes.includes(picked) ? picked : original.nodes[0] ?? '';
  const run = useMemo(() => shareClient(original, client), [original, client]);
  const summary = useMemo(() => shareSummary(run, spec, targets), [run, spec, targets]);
  const ladder = useMemo(() => extractLadderCard(run, spec, client || undefined), [run, spec, client]);
  const dims = useMemo(() => shareCardDimensions(run, spec, summary), [run, spec, summary]);
  const cardWidth = dims.width;
  const height = dims.height;
  const altText = ladder ? ladder.summaryText : summary.text;
  const cardHref = `/benchmarks/runs/${encodeURIComponent(original.id)}/card`;
  const settingPct = useCluster((s) => s.cluster?.settings.regression_pct ?? 5);
  // Match RunView: honour the threshold recorded with this run over the current setting.
  const regressionPct = typeof original.metadata.regression_pct === 'number' ? original.metadata.regression_pct : settingPct;
  const [rendered, setCard] = useState<CardState>({ status: 'loading' });
  // Never let a previous client's PNG be downloaded while rendering the new one.
  const card = rendered.status === 'ready' && rendered.summary !== summary ? { status: 'loading' as const } : rendered;
  const [retryNonce, setRetryNonce] = useState(0);
  const { copied: textCopied, copy: copySummaryText } = useCopy();
  const [imgCopy, setImgCopy] = useState<{ url: string; state: 'done' | 'failed' } | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    clearTimeout(copyTimer.current);
    const fontsReady = Promise.resolve(document.fonts.ready).catch(() => undefined);
    void fontsReady.then(() => {
      if (cancelled) return;
      const canvas = document.createElement('canvas');
      if (!drawShareCard(canvas, run, spec, regressionPct, summary)) {
        setCard({ status: 'error' });
        return;
      }
      canvas.toBlob((blob) => {
        if (cancelled) return;
        if (!blob) {
          setCard({ status: 'error' });
          return;
        }
        setCard({ status: 'ready', url: URL.createObjectURL(blob), blob, summary });
      }, 'image/png');
    });
    return () => { cancelled = true; };
  }, [run, spec, regressionPct, theme, retryNonce, summary]);

  // Revoke a PNG only once its replacement is shown (or on close), so the download link never points at a revoked URL.
  const pngUrl = card.status === 'ready' ? card.url : null;
  useEffect(() => () => { if (pngUrl) URL.revokeObjectURL(pngUrl); }, [pngUrl]);

  // Automatically resets to 'idle' whenever a new PNG is generated (e.g. theme switch).
  const imgCopied = pngUrl && imgCopy?.url === pngUrl ? imgCopy.state : 'idle';

  const dateTag = safeIsoTime(run.finished_ts ?? run.created_ts)?.slice(0, 10) ?? 'run';
  const suffix = original.bench_id === 'llm-inference' && original.nodes.length > 1
    ? `-${client.replace(/[^a-z0-9_-]/gi, '_')}` : '';
  const fileName = `sparkline-${run.bench_id}${suffix}-${dateTag}.png`;

  const copyImage = () => {
    if (card.status !== 'ready') return;
    const targetUrl = card.url;
    navigator.clipboard.write([new ClipboardItem({ 'image/png': card.blob })]).then(
      () => {
        if (!mounted.current) return;
        setImgCopy({ url: targetUrl, state: 'done' });
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => { if (mounted.current) setImgCopy(null); }, 2000);
      },
      () => {
        if (!mounted.current) return;
        setImgCopy({ url: targetUrl, state: 'failed' });
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => { if (mounted.current) setImgCopy(null); }, 4000);
      },
    );
  };

  const statusMsg =
    imgCopied === 'done'
      ? 'Copied to the clipboard'
      : imgCopied === 'failed'
        ? 'The browser blocked the clipboard; download instead'
        : textCopied?.key === 'summary'
          ? textCopied.ok ? 'Copied summary text' : 'The browser blocked the clipboard'
          : '';

  return (
    <Dialog
      open
      onClose={onClose}
      title="Share card"
      size="lg"
      description="A summary of this run in the current theme, ready to paste into a chat or a report."
      footer={
        <>
          <span className="bench-share__status" role="status">{statusMsg}</span>
          <a className="btn btn--ghost btn--md" href={cardHref} target="_blank" rel="noreferrer">
            <span className="btn__icon" aria-hidden="true"><ExternalLink /></span>Card view
          </a>
          {canCopyImages() ? (
            <Button variant="secondary" icon={imgCopied === 'done' ? <Check /> : <Copy />} disabled={card.status !== 'ready'} onClick={copyImage}>
              Copy image
            </Button>
          ) : (
            <Button variant="secondary" icon={textCopied?.ok ? <Check /> : <Copy />} onClick={() => { copySummaryText('summary', altText); }}>
              Copy summary
            </Button>
          )}
          {card.status === 'ready' ? (
            <a className="btn btn--primary btn--md" href={card.url} download={fileName}>
              <span className="btn__icon" aria-hidden="true"><Download /></span>Download PNG
            </a>
          ) : (
            <Button variant="primary" icon={<Download />} disabled>Download PNG</Button>
          )}
        </>
      }
    >
      {original.bench_id === 'llm-inference' && original.nodes.length > 1 ? (
        <label className="bench-share__client">
          Benchmark client
          <Select size="sm" value={client} onChange={(e) => { setPicked(e.target.value); }}>
            {original.nodes.map((node) => <option key={node} value={node}>{node}</option>)}
          </Select>
        </label>
      ) : null}
      <div className="bench-share__preview" style={{ aspectRatio: `${cardWidth} / ${height}` }}>
        {card.status === 'ready' ? (
          <img src={card.url} width={cardWidth} height={height} alt={`Sparkline share card: ${altText}.`} />
        ) : card.status === 'error' ? (
          <ProblemState
            compact
            message="Couldn’t render the share card"
            cause="This browser could not create a 2D canvas image."
            fix="Try again, or export the results as JSON or CSV."
            onRetry={() => {
              setCard({ status: 'loading' });
              setRetryNonce((n) => n + 1);
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
