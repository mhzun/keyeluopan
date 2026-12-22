// 课业罗盘 · Popup（工具栏弹窗）
import { computeStats } from '../lib/model.js';

const $ = (s) => document.querySelector(s);
const STORAGE_KEY = 'homeworkCompassState';
const PLATFORM_LABEL = { yuketang: '雨课堂', chaoxing: '学习通' };

let state = null;
let busy = false;
let notice = null; // { text, error }

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function applyTheme() {
  const pref = (state && state.settings && state.settings.theme) || 'system';
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
function fmtShort(ms) {
  if (!ms) return '';
  const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  const g = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  return `${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}
function greeting(now) {
  const h = Number(new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit' }).format(new Date(now)));
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}
function sourceText(src) {
  if (!src) return '未同步';
  switch (src.status) {
    case 'seed': return '初始快照';
    case 'ok': return '已同步 ' + fmtShort(src.at);
    case 'partial': return '部分同步 ' + fmtShort(src.at);
    case 'login_required': return '需要登录';
    case 'error': return '同步失败';
    default: return src.status || '';
  }
}
function countdown(ms) {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const mins = Math.floor((abs % 3600000) / 60000);
  if (diff >= 0) {
    if (days >= 3) return { text: `还剩 ${days} 天`, tone: 'ok' };
    if (days >= 1) return { text: `还剩 ${days} 天 ${hours} 小时`, tone: 'warn' };
    if (hours >= 1) return { text: `还剩 ${hours} 小时`, tone: 'danger' };
    return { text: `还剩 ${mins} 分钟`, tone: 'danger' };
  }
  if (days >= 1) return { text: `已截止 ${days} 天`, tone: 'danger' };
  if (hours >= 1) return { text: `已截止 ${hours} 小时`, tone: 'danger' };
  return { text: `已截止 ${mins} 分钟`, tone: 'danger' };
}

function todoHtml(t) {
  const overdue = !!(t.deadlineMs && t.deadlineMs < Date.now());
  const char = t.category === 'assignment' ? (t.platform === 'chaoxing' ? '作' : '考') : '讨';
  let side = '';
  if (t.deadlineMs) {
    const cd = countdown(t.deadlineMs);
    side = `<span class="countdown tone-${cd.tone}">${cd.text}</span><span class="date">${fmtShort(t.deadlineMs)} 截止</span>`;
  } else {
    side = `<span class="date">${esc(t.statusLabel || '')}</span>`;
  }
  const meta = [t.courseName, t.courseTeacher].filter(Boolean).join(' · ');
  return `<div class="pop-todo ${overdue ? 'overdue' : ''}">
    <span class="pop-ico ${t.category}">${char}</span>
    <div class="pop-main"><h4>${esc(t.title || '（无标题）')}</h4><p>${esc(meta)}${t.deadlineMs && t.statusLabel ? ' · ' + esc(t.statusLabel) : ''}</p></div>
    <div class="pop-side">${side}</div>
  </div>`;
}

function render() {
  if (!state) return;
  applyTheme();
  const stats = computeStats(state);
  const now = Date.now();
  const name = (state.user && state.user.name) || '同学';
  $('#hello').textContent = `${name}，${greeting(now)}`;
  $('#doneNum').textContent = String(stats.officialDone);
  $('#totalNum').textContent = String(stats.officialTotal);
  const pct = stats.officialRate;
  $('#ringPct').textContent = pct + '%';
  const c = 2 * Math.PI * 34;
  $('#ringFill').style.strokeDashoffset = String(c * (1 - Math.max(0, Math.min(100, pct)) / 100));

  const overdue = stats.officialTodos.filter((t) => t.deadlineMs && t.deadlineMs < now).length;
  const pl = $('#pendingLine');
  if (stats.officialPending > 0) {
    pl.innerHTML = `还有 <b>${stats.officialPending}</b> 项官方待办${overdue ? `，其中 <b>${overdue}</b> 项已过截止` : ''}`;
  } else if (stats.officialTotal) {
    pl.innerHTML = '<span class="ok">官方任务全部完成，干得漂亮</span>';
  } else {
    pl.textContent = '暂无官方任务数据，点击右上角同步';
  }

  const running = busy || !!(state.syncStatus && state.syncStatus.running);
  const sl = $('#syncLine');
  if (running) {
    sl.hidden = false;
    sl.innerHTML = `<span class="spinner"></span><span>${esc((state.syncStatus && state.syncStatus.message) || '正在同步两平台数据…')}</span>`;
  } else if (notice) {
    sl.hidden = false;
    sl.style.background = notice.error ? 'var(--coral-soft)' : 'var(--emerald-soft)';
    sl.style.color = notice.error ? 'var(--coral-ink)' : 'var(--emerald-ink)';
    sl.textContent = notice.text;
  } else {
    sl.hidden = true;
  }
  const sb = $('#syncBtn');
  sb.disabled = running;
  sb.classList.toggle('spinning', running);

  const list = stats.officialTodos.slice(0, 3);
  $('#todoList').innerHTML = list.length
    ? list.map(todoHtml).join('')
    : `<div class="pop-empty">${stats.officialTotal ? '官方待办已清空，保持住。' : '暂无待办数据，点击右上角同步按钮读取两平台。'}</div>`;

  const srcYt = state.sources.yuketang || {};
  const srcCx = state.sources.chaoxing || {};
  const yt = (state.platforms.yuketang && state.platforms.yuketang.courses) || [];
  const cx = (state.platforms.chaoxing && state.platforms.chaoxing.courses) || [];
  $('#platforms').innerHTML = `
    <div class="plat-box">
      <div class="row"><span class="name"><span class="dot ${esc(srcYt.status || '')}"></span>雨课堂</span><span class="big">${stats.ytAssignments.done + stats.ytDiscussions.done}<small>/${stats.ytAssignments.total + stats.ytDiscussions.total}</small></span></div>
      <span class="stat">${yt.length} 门课程 · ${esc(sourceText(srcYt))}</span>
    </div>
    <div class="plat-box">
      <div class="row"><span class="name"><span class="dot ${esc(srcCx.status || '')}"></span>学习通</span><span class="big">${stats.cxWorks.done + stats.cxDiscussions.done}<small>/${stats.cxWorks.total + stats.cxDiscussions.total}</small></span></div>
      <span class="stat">${cx.length} 门课程 · ${esc(sourceText(srcCx))}</span>
    </div>`;
}

function openDashboard(hash) {
  const url = chrome.runtime.getURL('dashboard/dashboard.html' + (hash || ''));
  chrome.tabs.create({ url, active: true });
  window.close();
}

async function doSync() {
  if (busy) return;
  const running = !!(state && state.syncStatus && state.syncStatus.running);
  if (running) return;
  busy = true;
  notice = null;
  render();
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SYNC', platforms: ['yuketang', 'chaoxing'] });
    if (!res) {
      notice = { text: '同步没有返回结果，请重试', error: true };
    } else if (res.ok) {
      const warn = Object.values(res.results || {}).reduce((n, r) => n + (r.ok ? r.warnings || 0 : 1), 0);
      notice = { text: `同步完成${res.newTodos && res.newTodos.length ? `，新增 ${res.newTodos.length} 项待办` : ''}${warn ? `（${warn} 项提示）` : ''}`, error: false };
    } else {
      const msg = Object.values(res.results || {}).map((r) => r.message).filter(Boolean).join('；');
      notice = { text: '同步失败：' + (msg || '请检查登录状态'), error: true };
    }
  } catch (e) {
    notice = { text: '同步请求失败：' + (e.message || e), error: true };
  } finally {
    busy = false;
  }
  render();
}

async function init() {
  try {
    const r = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (r && r.ok && r.state) state = r.state;
    if (r && r.version && r.version !== '1.1.0') {
      notice = { text: `后台是旧版本 v${r.version}，请到扩展页点「重新加载」后重开弹窗`, error: true };
    }
  } catch (e) { /* ignore */ }
  if (!state) {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEY);
      state = got[STORAGE_KEY] || null;
    } catch (e) { /* ignore */ }
  }
  if (state) {
    state.settings = state.settings || {};
    state.syncStatus = state.syncStatus || { running: false };
  }
  render();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY] && changes[STORAGE_KEY].newValue) {
      state = changes[STORAGE_KEY].newValue;
      state.settings = state.settings || {};
      state.syncStatus = state.syncStatus || { running: false };
      render();
    }
  });

  $('#syncBtn').addEventListener('click', doSync);
  $('#openDash').addEventListener('click', () => openDashboard(''));
  $('#allLink').addEventListener('click', () => openDashboard('#todos'));
  $('#openSettings').addEventListener('click', () => openDashboard('#settings'));
}

init();
