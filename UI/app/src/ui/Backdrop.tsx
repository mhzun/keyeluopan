import { useEffect, useState } from 'react';
import { useApp } from '@/lib/app-context';
import { getBackground } from '@/lib/background';

/** 取图片里最"鲜艳"的颜色作为主题强调色（饱和度×中间亮度加权） */
function dominantColor(img: HTMLImageElement): { r: number; g: number; b: number } | null {
  const cv = document.createElement('canvas');
  const W = 48;
  cv.width = W;
  cv.height = W;
  const ctx = cv.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, W, W);
  const d = ctx.getImageData(0, 0, W, W).data;
  let best: { r: number; g: number; b: number } | null = null;
  let bestScore = -1;
  let ar = 0;
  let ag = 0;
  let ab = 0;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    ar += r;
    ag += g;
    ab += b;
    n += 1;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const score = sat * (1 - Math.abs(lum - 0.5));
    if (score > bestScore) {
      bestScore = score;
      best = { r, g, b };
    }
  }
  return best || (n ? { r: ar / n, g: ag / n, b: ab / n } : null);
}

function applyAccent(c: { r: number; g: number; b: number }) {
  const html = document.documentElement;
  const dark = html.dataset.theme === 'dark';
  let r = Math.round(c.r);
  let g = Math.round(c.g);
  let b = Math.round(c.b);
  if (dark) {
    r = Math.round(r + (255 - r) * 0.35);
    g = Math.round(g + (255 - g) * 0.35);
    b = Math.round(b + (255 - b) * 0.35);
  } else {
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (lum > 0.7) {
      const k = 0.7 / Math.max(lum, 0.001);
      r = Math.round(r * k);
      g = Math.round(g * k);
      b = Math.round(b * k);
    }
  }
  html.style.setProperty('--emerald', `rgb(${r} ${g} ${b})`);
  html.style.setProperty('--accent-emerald', `rgb(${r} ${g} ${b})`);
  html.style.setProperty('--emerald-soft', `rgba(${r}, ${g}, ${b}, 0.12)`);
}

function clearAccent() {
  const html = document.documentElement;
  html.style.removeProperty('--emerald');
  html.style.removeProperty('--accent-emerald');
  html.style.removeProperty('--emerald-soft');
}

/**
 * 自定义背景层（参考 Tessara 的做法）：
 * 图片放在 z-index 0 的背景层里，玻璃引擎会把"控件背后的 DOM"画进快照去折射，
 * 而不是把大图铺在 body 上再叠半透明面板 + backdrop-filter（那样每帧重绘必卡）。
 */
export function Backdrop() {
  const { state } = useApp();
  const enabled = !!state?.settings?.backgroundImage;
  const dim = Number(state?.settings?.backgroundDim ?? 35);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let objectUrl: string | null = null;
    const release = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    };
    const load = () => {
      void getBackground().then((blob) => {
        release();
        objectUrl = blob ? URL.createObjectURL(blob) : null;
        setUrl(objectUrl);
        if (objectUrl) {
          const img = new Image();
          img.onload = () => {
            const c = dominantColor(img);
            if (c) applyAccent(c);
          };
          img.src = objectUrl;
        } else {
          clearAccent();
        }
      });
    };
    if (enabled) load();
    else {
      release();
      setUrl(null);
      clearAccent();
    }
    window.addEventListener('compass:background', load);
    return () => {
      window.removeEventListener('compass:background', load);
      release();
      clearAccent();
    };
  }, [enabled]);

  useEffect(() => {
    document.documentElement.classList.toggle('has-custom-bg', enabled && url !== null);
  }, [enabled, url]);

  if (!enabled || url === null) return null;
  return (
    <div aria-hidden className="compass-backdrop">
      <img src={url} alt="" className="compass-backdrop-img" onError={() => setUrl(null)} />
      <div className="compass-backdrop-dim" style={{ opacity: dim / 100 }} />
    </div>
  );
}