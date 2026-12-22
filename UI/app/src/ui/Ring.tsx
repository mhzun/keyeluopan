import { useId, type CSSProperties, type ReactNode } from 'react';

type RingProps = {
  pct: number;
  size?: number;
  stroke?: number;
  children?: ReactNode;
  className?: string;
  trackClass?: string;
  ticks?: boolean;
  delay?: number;
};

export function Ring({ pct, size = 168, stroke = 11, children, className = '', trackClass = '', ticks = false, delay = 0.15 }: RingProps) {
  const gid = useId().replace(/:/g, '');
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = (size - stroke) / 2 - 7;
  const c = 2 * Math.PI * r;
  const off = c * (1 - p / 100);
  const cx = size / 2;
  const style = {
    '--ring-c': `${c.toFixed(2)}`,
    '--ring-off': off.toFixed(2),
    '--ring-delay': `${delay}s`,
  } as CSSProperties;
  return (
    <div className={`ring-wrap ${className}`} style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden="true" className="ring-svg">
        <defs>
          <linearGradient id={`ring-grad-${gid}`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="var(--emerald)" />
            <stop offset=".52" stopColor="var(--emerald)" />
            <stop offset="1" stopColor="var(--accent-gold)" />
          </linearGradient>
        </defs>
        {ticks
          ? Array.from({ length: 60 }, (_, i) => {
              const a = (i * 6 * Math.PI) / 180;
              const r1 = size / 2 - 1.5;
              const r2 = size / 2 - (i % 5 === 0 ? 5.5 : 3.5);
              return (
                <line
                  key={i}
                  x1={cx + Math.sin(a) * r1}
                  y1={cx - Math.cos(a) * r1}
                  x2={cx + Math.sin(a) * r2}
                  y2={cx - Math.cos(a) * r2}
                  stroke="currentColor"
                  strokeWidth={i % 5 === 0 ? 1.4 : 0.8}
                  opacity={i % 5 === 0 ? 0.35 : 0.16}
                />
              );
            })
          : null}
        <circle cx={cx} cy={cx} r={r} fill="none" strokeWidth={stroke} className={`ring-track ${trackClass}`} />
        <circle
          cx={cx}
          cy={cx}
          r={r}
          fill="none"
          stroke={`url(#ring-grad-${gid})`}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c.toFixed(2)}
          strokeDashoffset={off.toFixed(2)}
          transform={`rotate(-90 ${cx} ${cx})`}
          className="ring-fill"
          style={style}
        />
      </svg>
      {children ? <div className="ring-center">{children}</div> : null}
    </div>
  );
}
