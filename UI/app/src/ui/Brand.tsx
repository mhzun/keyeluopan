import type { CSSProperties } from 'react';

export function BrandMark({ size = 42 }: { size?: number }) {
  return (
    <span className="brand-tile" style={{ width: size, height: size, borderRadius: size * 0.31 }}>
      <svg viewBox="0 0 48 48" width={size * 0.7} height={size * 0.7} fill="none" aria-hidden="true">
        <circle cx="24" cy="24" r="15.5" stroke="#FFF7E6" strokeWidth="2.6" opacity=".95" />
        <circle cx="24" cy="24" r="15.5" stroke="#F3D9A4" strokeWidth="1" strokeDasharray="1.5 3.4" opacity=".75" />
        <path d="M24 11.5 28.6 24h-9.2Z" fill="#FFD9C7" />
        <path d="M24 36.5 28.6 24h-9.2Z" fill="#F3C56B" />
        <circle cx="24" cy="24" r="2.6" fill="#FFF7E6" />
      </svg>
    </span>
  );
}

export function PlatformMark({ platform, size = 'md' }: { platform: string; size?: 'sm' | 'md' | 'lg' }) {
  const isYt = platform === 'yuketang';
  return (
    <span className={`pm pm-${isYt ? 'yt' : 'cx'} pm-${size}`} aria-hidden="true">
      {isYt ? '雨' : '学'}
    </span>
  );
}

/** 装饰用罗盘玫瑰：放在主视觉玻璃后面，随玻璃折射。 */
export function CompassRose({ className = '', style }: { className?: string; style?: CSSProperties }) {
  const ticks = Array.from({ length: 72 }, (_, i) => i * 5);
  return (
    <svg viewBox="0 0 520 520" className={className} style={style} fill="none" aria-hidden="true">
      <circle cx="260" cy="260" r="228" stroke="currentColor" strokeWidth="1" opacity=".55" />
      <circle cx="260" cy="260" r="196" stroke="currentColor" strokeWidth="1" strokeDasharray="2 7" opacity=".5" />
      <circle cx="260" cy="260" r="150" stroke="currentColor" strokeWidth="1" opacity=".35" />
      {ticks.map((deg) => {
        const major = deg % 45 === 0;
        const mid = deg % 15 === 0;
        const len = major ? 22 : mid ? 12 : 6;
        const rad = (deg * Math.PI) / 180;
        const x1 = 260 + Math.sin(rad) * 228;
        const y1 = 260 - Math.cos(rad) * 228;
        const x2 = 260 + Math.sin(rad) * (228 - len);
        const y2 = 260 - Math.cos(rad) * (228 - len);
        return <line key={deg} x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth={major ? 2 : 1} opacity={major ? 0.7 : 0.4} />;
      })}
      <path d="M260 62 286 260 260 232 234 260Z" fill="currentColor" opacity=".3" />
      <path d="M260 458 286 260 260 288 234 260Z" fill="currentColor" opacity=".14" />
      <path d="M458 260 260 286 288 260 260 234Z" fill="currentColor" opacity=".2" />
      <path d="M62 260 260 286 232 260 260 234Z" fill="currentColor" opacity=".2" />
      <circle cx="260" cy="260" r="10" stroke="currentColor" strokeWidth="2" opacity=".7" />
      <circle cx="260" cy="260" r="3.5" fill="currentColor" opacity=".8" />
      {['N', 'E', 'S', 'W'].map((d, i) => {
        const ang = (i * Math.PI) / 2;
        const x = 260 + Math.sin(ang) * 250;
        const y = 260 - Math.cos(ang) * 250;
        return (
          <text key={d} x={x} y={y + 5} textAnchor="middle" fontSize="15" fill="currentColor" opacity=".7" fontFamily="Fraunces Variable, Georgia, serif">
            {d}
          </text>
        );
      })}
    </svg>
  );
}

export function EmptyState({ title, text }: { title: string; text?: string }) {
  return (
    <div className="empty-state">
      <span className="empty-orbit" aria-hidden="true">
        <CompassRose />
      </span>
      <strong>{title}</strong>
      {text ? <span>{text}</span> : null}
    </div>
  );
}
