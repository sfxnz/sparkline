// Original Sparkline benchmark poster card (Option A: Oscilloscope Meter Rows) for Decode
// (`llm-decode`) and Prefill (`llm-prefill`). Rendered inline in RunView and standalone on
// /benchmarks/runs/:id/card?theme=dark|light.
import { useId, type CSSProperties } from 'react';
import type { LadderCardData } from './ladderModel';
import './ladder.css';

interface Props {
  card: LadderCardData;
  /** True on the standalone /benchmarks/runs/:id/card route for clean PNG capture framing. */
  standalone?: boolean;
  /** Readiness attribute for automated Playwright capture (`data-card-ready="true"`). */
  ready?: boolean;
}

function SparklineEmblem() {
  return (
    <span className="spark-card__emblem" aria-hidden="true">
      <svg viewBox="0 0 32 32" width="22" height="22" fill="none">
        <rect width="32" height="32" rx="8" fill="currentColor" />
        <path
          d="M6.5 19.5h4.2l2.6-7.5 4.2 12.5 3.1-9.2 1.6 4.2h3.3"
          stroke="#ffffff"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

function MicroSparkline({ values }: { values: readonly number[] }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  if (values.length < 2) return null;

  const W = 78;
  const H = 26;
  const padX = 4;
  const padY = 4;
  const innerW = W - padX * 2;
  const innerH = H - padY * 2;

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(0.08, max - min);
  // Keep flat curves visually balanced rather than pinned to one edge.
  const pts = values.map((v, i) => {
    const x = padX + (innerW * i) / (values.length - 1);
    const norm = max - min < 0.02 ? 0.65 : 0.14 + 0.86 * ((v - min) / span);
    const y = padY + innerH * (1 - norm);
    return { x, y };
  });

  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const first = pts[0];
  const last = pts[pts.length - 1];
  const area = first && last ? `${line} L ${last.x.toFixed(1)} ${H - 1} L ${first.x.toFixed(1)} ${H - 1} Z` : '';

  const strokeId = `micro-stroke-${uid}`;
  const areaId = `micro-area-${uid}`;

  return (
    <svg className="spark-card__micro" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true">
      <defs>
        <linearGradient id={strokeId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--meter-accent-a)" />
          <stop offset="100%" stopColor="var(--meter-accent-b)" />
        </linearGradient>
        <linearGradient id={areaId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="var(--meter-micro-top)" />
          <stop offset="100%" stopColor="var(--meter-micro-bottom)" />
        </linearGradient>
      </defs>
      {area ? <path d={area} fill={`url(#${areaId})`} /> : null}
      <path d={line} fill="none" stroke={`url(#${strokeId})`} strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      {last ? (
        <>
          <circle cx={last.x} cy={last.y} r="5.5" className="spark-card__micro-halo" />
          <circle cx={last.x} cy={last.y} r="2.6" className="spark-card__micro-dot" />
        </>
      ) : null}
    </svg>
  );
}

export function BenchmarkLadderCard({ card, standalone = false, ready }: Props) {
  const statusTone =
    card.status === 'succeeded'
      ? 'ok'
      : card.status === 'failed'
        ? 'crit'
        : card.status === 'cancelled'
          ? 'stale'
          : 'accent';

  return (
    <article
      className={`spark-card${standalone ? ' spark-card--standalone' : ''}`}
      data-bench-kind={card.kind}
      data-card-ready={ready === undefined ? undefined : ready ? 'true' : 'false'}
      aria-label={card.summaryText}
    >
      <div className="spark-card__ambient" aria-hidden="true" />
      <div className="spark-card__accent-edge" aria-hidden="true" />

      {/* 1. Asymmetric Editorial Header */}
      <header className="spark-card__header">
        <div className="spark-card__identity">
          <div className="spark-card__eyebrow">
            <SparklineEmblem />
            <span className="spark-card__wordmark">Sparkline</span>
            <span className="spark-card__divider" aria-hidden="true" />
            <span className="spark-card__category">{card.categoryLabel}</span>
            {card.simulated ? <span className="spark-card__sim">SIMULATED</span> : null}
          </div>
          {standalone ? (
            <h1 className="spark-card__model">{card.modelName}</h1>
          ) : (
            <h2 className="spark-card__model">{card.modelName}</h2>
          )}
        </div>

        <div className="spark-card__aside">
          <div className="spark-card__origin num">
            <span className="spark-card__cluster">{card.clusterLabel}</span>
            <span className="spark-card__sep" aria-hidden="true">·</span>
            <span className={`spark-card__status spark-card__status--${statusTone}`}>
              <span className="spark-card__status-dot" aria-hidden="true" />
              {card.statusLabel}
            </span>
          </div>

          <div className="spark-card__peak-block">
            <MicroSparkline values={card.sparkPoints} />
            <div className="spark-card__peak-readout num">
              <span className="spark-card__peak-num">{card.peakText}</span>
              <span className="spark-card__peak-cap">{card.peakCaption}</span>
            </div>
          </div>
        </div>

        {card.metaLine ? <p className="spark-card__meta num">{card.metaLine}</p> : null}
      </header>

      {/* 2. Oscilloscope Meter Rows */}
      <div className="spark-meters" role="region" aria-label={card.title}>
        <div className="spark-meters__head" aria-hidden="true">
          <span>{card.columns[0]}</span>
          <span className="spark-meters__head-num">{card.columns[1]}</span>
          <span className="spark-meters__head-num">{card.columns[2]}</span>
        </div>

        {card.rows.length > 0 ? (
          <ol className="spark-meters__list">
            {card.rows.map((row) => {
              const pct = Math.max(0, Math.min(100, row.barRatio * 100));
              const showCursor = row.state !== 'excluded' && row.state !== 'failed' && pct > 0.5 && pct < 99.5;
              const rowClass = [
                'spark-meter',
                `spark-meter--${row.state}`,
                row.isPeak ? 'is-peak' : '',
              ].filter(Boolean).join(' ');

              return (
                <li
                  key={row.key}
                  className={rowClass}
                  style={{ '--pct': pct.toFixed(3) } as CSSProperties}
                >
                  {row.isPeak ? <span className="spark-meter__peak-bar" aria-hidden="true" /> : null}
                  {row.barRatio > 0 && row.state !== 'excluded' && row.state !== 'failed' ? (
                    <span className="spark-meter__fill" aria-hidden="true" />
                  ) : null}
                  {showCursor ? <span className="spark-meter__cursor" aria-hidden="true" /> : null}

                  <div className="spark-meter__content">
                    <div className="spark-meter__left">
                      <span className="spark-meter__step num">{row.step}</span>
                      {row.subline ? <span className="spark-meter__sub num">{row.subline}</span> : null}
                    </div>

                    <div className={`spark-meter__primary spark-meter__primary--${row.state} num`}>
                      <span className="spark-meter__primary-val">{row.primaryText}</span>
                      {row.primaryUnit ? <span className="spark-meter__unit">{row.primaryUnit}</span> : null}
                    </div>

                    <div className="spark-meter__secondary num">
                      <span className="spark-meter__secondary-val">{row.secondaryText}</span>
                      {row.secondaryUnit ? <span className="spark-meter__unit">{row.secondaryUnit}</span> : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="spark-meters__empty">
            {card.status === 'running' || card.status === 'queued'
              ? 'Running unmeasured warmup and preparing first point…'
              : 'No measurements recorded for this run.'}
          </div>
        )}
      </div>

      {/* 3. Single-Line Telemetry Rail & Quiet Footer */}
      <footer className="spark-card__footer">
        {card.rail.length > 0 ? (
          <ul className="spark-rail num" aria-label="Hardware telemetry verification">
            {card.rail.map((item) => (
              <li key={item.label} className={`spark-rail__item spark-rail__item--${item.tone}`}>
                {item.tone !== 'neutral' ? <span className="spark-rail__dot" aria-hidden="true" /> : null}
                <span>{item.label}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="spark-card__footnote">{card.footnote}</p>
        <div className="spark-card__colophon">
          <span className="spark-card__repo">github.com/sfxnz/sparkline</span>
          {card.dateIso ? <time className="spark-card__date num" dateTime={card.dateIso}>{card.dateIso}</time> : null}
        </div>
      </footer>
    </article>
  );
}
