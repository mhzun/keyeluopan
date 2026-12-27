// 课业罗盘 · 展示层格式化工具（日期、倒计时、进度与状态文案）
import { courseIdOf, courseSummary } from './model.js';

export const PLATFORM_LABEL: Record<string, string> = { yuketang: '雨课堂', chaoxing: '学习通' };

export const TYPE_CHAR: Record<number, string> = { 0: '视', 5: '考', 6: '作', 7: '练', 8: '堂', 9: '试' };

export function truncate(s: unknown, n: number) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

const dtfCache: Record<string, Intl.DateTimeFormat> = {};
function partsOf(ms: number, opts: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify(opts);
  const dtf = dtfCache[key] || (dtfCache[key] = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', ...opts }));
  const out: Record<string, string> = {};
  for (const p of dtf.formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
}
const yearStr = (ms: number) => partsOf(ms, { year: 'numeric' }).year;

export function fmtDateTime(ms?: number | null) {
  if (!ms) return '';
  const p = partsOf(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year !== yearStr(Date.now()) ? p.year + '-' : ''}${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
export function fmtFull(ms?: number | null) {
  if (!ms) return '';
  const p = partsOf(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
export function fmtShort(ms?: number | null) {
  if (!ms) return '';
  const p = partsOf(ms, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
export function fmtTime(ms?: number | null) {
  if (!ms) return '';
  const p = partsOf(ms, { hour: '2-digit', minute: '2-digit' });
  return `${p.hour}:${p.minute}`;
}
export function dateLine(now: number) {
  const p = partsOf(now, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  return `${p.year}年${p.month}月${p.day}日 · ${p.weekday}`;
}
export function greeting(now: number) {
  const h = Number(partsOf(now, { hour: '2-digit' }).hour);
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}

export type Tone = 'ok' | 'warn' | 'danger' | 'none';
export function countdownInfo(ms: number, now = Date.now()): { text: string; tone: Tone; overdue: boolean } {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const mins = Math.floor((abs % 3600000) / 60000);
  if (diff >= 0) {
    if (days >= 3) return { text: `还剩 ${days} 天`, tone: 'ok', overdue: false };
    if (days >= 1) return { text: `还剩 ${days} 天 ${hours} 小时`, tone: 'warn', overdue: false };
    if (hours >= 1) return { text: `还剩 ${hours} 小时 ${mins} 分`, tone: 'danger', overdue: false };
    return { text: `还剩 ${mins} 分钟`, tone: 'danger', overdue: false };
  }
  if (days >= 1) return { text: `已截止 ${days} 天`, tone: 'danger', overdue: true };
  if (hours >= 1) return { text: `已截止 ${hours} 小时`, tone: 'danger', overdue: true };
  return { text: `已截止 ${mins} 分钟`, tone: 'danger', overdue: true };
}

export function sourceShort(src: any) {
  if (!src) return '未知';
  switch (src.status) {
    case 'seed':
      return '初始快照';
    case 'ok':
      return '已同步 ' + fmtShort(src.at);
    case 'partial':
      return '部分同步 ' + fmtShort(src.at);
    case 'login_required':
      return '需要登录';
    case 'error':
      return '同步失败';
    default:
      return src.status || '未知';
  }
}

export function courseProgress(c: any) {
  if (c.platform === 'yuketang') return Math.max(0, Math.min(100, Math.round(Number(c.progress) || 0)));
  const s: any = courseSummary(c);
  if (s.pointsTotal) return Math.max(0, Math.min(100, Math.round((s.pointsDone / s.pointsTotal) * 100)));
  return Math.max(0, Math.min(100, Math.round(Number(c.taskProgress) || 0)));
}

/** 课程在「待办数」映射里的键：与待办条目的 courseId 同一口径（优先平台原生 courseId） */
export function pendingKeyOf(platform: string, course: any) {
  return `${platform}:${courseIdOf(course)}`;
}

export function pendingMapOf(stats: any) {
  const m = new Map<string, number>();
  for (const t of stats.officialTodos) {
    const k = `${t.platform}:${t.courseId}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

export function todayStamp() {
  const p = partsOf(Date.now(), { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}${p.month}${p.day}`;
}

export function csvCell(v: unknown) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

export function pctColor(pct: number) {
  if (pct >= 90) return 'var(--accent-emerald)';
  if (pct >= 60) return 'var(--accent-gold)';
  return 'var(--accent-coral)';
}
