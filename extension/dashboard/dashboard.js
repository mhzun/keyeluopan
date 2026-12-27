// 课业罗盘 · 看板逻辑
// 支持两种运行方式：
//  1) 作为扩展页面运行（chrome.storage + 后台 Service Worker 同步）
//  2) 通过本地 HTTP 直接预览（演示模式：读取种子数据，按钮只做提示）
import { SEED_STATE } from '../data/seed.js';
import { computeStats, courseSummary, hasActionHint, todoActionLabel, courseIdOf } from '../lib/model.js';

const STORAGE_KEY = 'homeworkCompassState';
const DEMO_KEY = 'homeworkCompassDemoState';
const EXPECT_VERSION = '1.1.0';
const hasChrome = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);

const DEFAULT_SETTINGS = {
  autoSyncMinutes: 60,
  notifications: true,
  deadlineLeadHours: 72,
  dailyDigest: true,
  digestTime: '20:00',
  theme: 'system',
};

const PLATFORM_LABEL = { yuketang: '雨课堂', chaoxing: '学习通' };
const TYPE_CHAR = { 0: '视', 5: '考', 6: '作', 7: '练', 8: '堂', 9: '试' };
const VIEW_META = {
  overview: { eyebrow: '学习总览', title: '总览', placeholder: '' },
  todos: { eyebrow: '待办清单', title: '待办清单', placeholder: '搜索待办标题、课程…' },
  courses: { eyebrow: '课程档案', title: '我的课程', placeholder: '搜索课程或教师…' },
  insights: { eyebrow: '讨论与公告', title: '讨论与公告', placeholder: '搜索话题、公告或课程…' },
  settings: { eyebrow: '偏好与数据', title: '设置', placeholder: '' },
};
const VALID_VIEWS = Object.keys(VIEW_META);
const ICON_CLIP = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.5 12.5 21a5 5 0 0 1-7.1-7.1l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.8 1.8 0 0 1-2.5-2.5l7.7-7.7"/></svg>`;
const ICON_EMPTY = `<svg viewBox="0 0 64 64" width="52" height="52" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="32" cy="32" r="22" stroke-dasharray="3 4"/><path d="M32 17 37 32 27 32Z" fill="currentColor" opacity=".22"/><path d="M32 47 37 32 27 32Z" fill="currentColor" opacity=".12"/><circle cx="32" cy="32" r="3" fill="currentColor"/></svg>`;

let state = null;
let backendVersion = '';
let ui = { view: 'overview', platform: 'all', query: '', todoTab: 'official', courseFilter: 'all', insightFilter: 'all' };
let drawer = null; // { courseId, tab }
let syncBusy = false;
let wasRunning = false;
let pendingSync = null; // { all: boolean, platforms: Set<string> } 排队合并的同步请求
let lastViewSig = '';
let lastRenderDateKey = '';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const clone = (v) => JSON.parse(JSON.stringify(v));

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function truncate(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

const dtfCache = {};
function partsOf(ms, opts) {
  const key = JSON.stringify(opts);
  const dtf = dtfCache[key] || (dtfCache[key] = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', ...opts }));
  const out = {};
  for (const p of dtf.formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
}
const yearStr = (ms) => partsOf(ms, { year: 'numeric' }).year;

function fmtDateTime(ms) {
  if (!ms) return '';
  const p = partsOf(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year !== yearStr(Date.now()) ? p.year + '-' : ''}${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function fmtFull(ms) {
  if (!ms) return '';
  const p = partsOf(ms, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function fmtShort(ms) {
  if (!ms) return '';
  const p = partsOf(ms, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function dateLine(now) {
  const p = partsOf(now, { year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'long' });
  return `${p.year}年${p.month}月${p.day}日 ${p.weekday}`;
}
function greeting(now) {
  const h = Number(partsOf(now, { hour: '2-digit' }).hour);
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}
function countdownInfo(ms) {
  const diff = ms - Date.now();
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
function dayKeyOf(ms) {
  const p = partsOf(ms, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}
function refreshCountdowns() {
  let needsRender = false;
  $$('[data-deadline]').forEach((el) => {
    const ms = Number(el.dataset.deadline);
    if (!ms) return;
    const c = countdownInfo(ms);
    const prevAttr = el.dataset.overdue;
    if (prevAttr != null && (prevAttr === '1') !== c.overdue) needsRender = true;
    el.dataset.overdue = c.overdue ? '1' : '0';
    el.textContent = c.text;
    el.classList.remove('tone-danger', 'tone-warn', 'tone-ok', 'tone-none');
    el.classList.add('tone-' + c.tone);
  });
  // 截止状态翻转（未截止 → 已截止）或跨天（上海时区）时整页重绘，
  // 让“已过截止”计数、行样式和日期问候语同步更新
  const today = dayKeyOf(Date.now());
  if (lastRenderDateKey && today !== lastRenderDateKey) needsRender = true;
  if (needsRender && state) render();
}

function sourceShort(src) {
  if (!src) return '未知';
  switch (src.status) {
    case 'seed': return '初始快照';
    case 'ok': return '已同步 ' + fmtShort(src.at);
    case 'partial': return '部分同步 ' + fmtShort(src.at);
    case 'login_required': return '需要登录';
    case 'error': return '同步失败';
    default: return src.status || '未知';
  }
}
function sourceTone(src) {
  if (!src) return '';
  if (src.status === 'ok') return 'ok';
  if (src.status === 'partial') return 'partial';
  if (src.status === 'login_required' || src.status === 'error') return src.status;
  return '';
}

function makeDemoState() {
  return {
    schemaVersion: 1,
    seededAt: SEED_STATE.seededAt,
    syncedAt: SEED_STATE.syncedAt,
    attemptedAt: SEED_STATE.attemptedAt,
    sources: clone(SEED_STATE.sources),
    user: clone(SEED_STATE.user),
    knownPending: clone(SEED_STATE.knownPending || []),
    platforms: clone(SEED_STATE.platforms),
    settings: { ...DEFAULT_SETTINGS },
    syncStatus: { running: false, current: null, message: '', startedAt: null, finishedAt: null, results: null },
    meta: { notifiedDeadlines: {}, lastDigestDate: '' },
  };
}
function persistDemo() {
  if (hasChrome) return;
  try { localStorage.setItem(DEMO_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 主题
// ---------------------------------------------------------------------------
function resolvedTheme() {
  const pref = (state && state.settings && state.settings.theme) || 'system';
  if (pref === 'dark' || pref === 'light') return pref;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme() {
  const pref = (state && state.settings && state.settings.theme) || 'system';
  document.documentElement.dataset.theme = resolvedTheme();
  const btn = $('#themeBtn');
  if (btn) btn.title = pref === 'system' ? `跟随系统（当前${resolvedTheme() === 'dark' ? '深色' : '浅色'}）· 点击切换` : pref === 'dark' ? '深色模式 · 点击切换' : '浅色模式 · 点击切换';
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
function toast(msg, tone = '') {
  const stack = $('#toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast' + (tone ? ' ' + tone : '');
  el.textContent = msg;
  stack.appendChild(el);
  while (stack.children.length > 3) stack.firstElementChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 240);
  }, tone === 'error' ? 5200 : 3800);
}

// ---------------------------------------------------------------------------
// 状态读写 / 设置 / 同步
// ---------------------------------------------------------------------------
function isSyncing() {
  return syncBusy || !!(state.syncStatus && state.syncStatus.running);
}

async function updateSettings(patch) {
  if (hasChrome) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch });
      if (r && r.ok) state = r.state;
      else toast((r && r.message) || '保存设置失败', 'error');
    } catch (e) {
      toast('保存设置失败：' + (e.message || e), 'error');
    }
  } else {
    state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}), ...patch };
    persistDemo();
  }
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  applyTheme();
  render();
}

async function toggleTheme() {
  await updateSettings({ theme: resolvedTheme() === 'dark' ? 'light' : 'dark' });
}

function normalizeSyncRequest(platform) {
  if (Array.isArray(platform)) {
    const list = platform.filter(Boolean);
    if (!list.length) return { all: true, platforms: new Set() };
    return { all: false, platforms: new Set(list) };
  }
  if (!platform) return { all: true, platforms: new Set() };
  return { all: false, platforms: new Set([platform]) };
}

function mergePendingSync(req) {
  if (!pendingSync) pendingSync = { all: false, platforms: new Set() };
  if (req.all) {
    pendingSync.all = true;
    pendingSync.platforms.clear();
  } else if (!pendingSync.all) {
    for (const p of req.platforms) pendingSync.platforms.add(p);
  }
}

function flushPendingSync() {
  if (!pendingSync || syncBusy || isSyncing()) return;
  const req = pendingSync;
  pendingSync = null;
  triggerSync(req.all ? undefined : Array.from(req.platforms));
}

async function triggerSync(platform) {
  if (!hasChrome) {
    toast('预览模式：请把 extension 文件夹作为「已解压的扩展程序」加载到 Chrome / Edge，即可同步真实数据。', 'ok');
    return;
  }
  const initial = normalizeSyncRequest(platform);
  // 正在同步时不丢弃请求，按平台合并排队；当前同步结束后自动补跑一次
  if (syncBusy || isSyncing()) {
    mergePendingSync(initial);
    return;
  }
  syncBusy = true;
  refreshSyncChrome();
  try {
    let req = initial;
    for (;;) {
      let toastMsg = '';
      let toastTone = 'ok';
      let requestFailed = false;
      try {
        const platforms = req.all ? undefined : Array.from(req.platforms);
        const res = await chrome.runtime.sendMessage({ type: 'SYNC', platforms });
        if (!res || typeof res !== 'object') {
          toastMsg = '同步没有返回结果，请稍后重试';
          toastTone = 'error';
        } else {
          const parts = [];
          let anyFail = false;
          for (const p of Object.keys(res.results || {})) {
            const r = res.results[p];
            const label = PLATFORM_LABEL[p] || p;
            if (r.ok) parts.push(`${label} ${r.courses} 门课程${r.warnings ? `（${r.warnings} 项提示）` : ''}`);
            else { anyFail = true; parts.push(`${label}失败：${r.message || '未知原因'}`); }
          }
          toastMsg = (res.ok ? (anyFail ? '部分完成 · ' : '同步完成 · ') : '同步失败 · ') + parts.join(' ｜ ');
          if (res.ok && res.newTodos && res.newTodos.length) toastMsg += ` · 新增 ${res.newTodos.length} 项待办`;
          toastTone = res.ok ? (anyFail ? 'error' : 'ok') : 'error';
        }
      } catch (e) {
        toastMsg = '同步请求失败：' + (e.message || e);
        toastTone = 'error';
        requestFailed = true;
      }
      if (toastMsg) toast(toastMsg, toastTone);
      if (requestFailed) {
        pendingSync = null;
        break;
      }
      if (!pendingSync) break;
      req = pendingSync;
      pendingSync = null;
    }
  } finally {
    syncBusy = false;
  }
  refreshSyncChrome();
  render();
}

async function resetSeed() {
  if (!window.confirm('确定恢复为初始快照（虚构演示数据）吗？\n当前同步得到的最新数据与待办基线将被覆盖（偏好设置会保留）。')) return;
  if (hasChrome) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'RESET_SEED' });
      if (r && r.ok) {
        if (r.state) {
          state = r.state;
          afterStateChange();
        }
        toast('已恢复为初始快照', 'ok');
      } else toast((r && r.message) || '恢复失败', 'error');
    } catch (e) {
      toast('恢复失败：' + (e.message || e), 'error');
    }
  } else {
    const keepSettings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
    state = makeDemoState();
    state.settings = keepSettings;
    persistDemo();
    applyTheme();
    render();
    maybeAutoLogin();
    toast('已恢复为初始快照（预览）', 'ok');
  }
}

function openExternal(url) {
  if (!url) return;
  if (hasChrome && chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
  else window.open(url, '_blank', 'noopener');
}

// ---------------------------------------------------------------------------
// 扫码登录：登录态失效时自动发起（两个平台可同时出码），确认后自动关窗并同步
// ---------------------------------------------------------------------------
let loginPanels = {}; // platform -> { session, startedAt, stopped, refreshing, lastSig }
let loginPollTimer = null;
let loginPollBusy = false;
const autoLoginTried = {}; // platform -> true（本轮登录态失效已自动发起过 / 用户已手动关闭）
const loginFlowSeq = {}; // platform -> 最近一次发起/关闭序号，防止过期响应覆盖或复活面板
const loginStarting = {}; // platform -> 正在等待 LOGIN_START 回执的序号

function loginSessionSig(session, stateName) {
  const s = session || {};
  return [stateName || s.state || '', s.message || '', s.nickname || '', s.qrImage || '', s.expiresAt || 0].join('|');
}

async function sendLoginStop(platform) {
  if (!hasChrome) return;
  try { await chrome.runtime.sendMessage({ type: 'LOGIN_STOP', platform }); } catch (e) { /* ignore */ }
}

function syncLoginTimer() {
  const active = Object.values(loginPanels).some((en) => en && !en.stopped);
  if (active && !loginPollTimer) loginPollTimer = setInterval(loginPollTick, 2000);
  if (!active && loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

const LOGIN_STATE_TEXT = {
  starting: '正在打开登录页并获取二维码…',
  waiting: '等待扫码…',
  scanned: '已扫码，请在手机上点击确认',
  confirmed: '登录成功',
  expired: '二维码已失效，请刷新二维码',
  dead: '登录页面已被关闭，请重新发起登录',
  error: '登录发起失败',
};

function loginBlockHtml(platform) {
  const entry = loginPanels[platform];
  const session = entry.session || {};
  const label = PLATFORM_LABEL[platform] || platform;
  const st = session.state || 'starting';
  const text = LOGIN_STATE_TEXT[st] || st;
  const hasQr = !!session.qrImage;
  const qrHtml = hasQr
    ? `<div class="login-qr-box"><img class="login-qr-img" src="${esc(session.qrImage)}" alt="${esc(label)}登录二维码"></div>`
    : st === 'starting'
      ? `<div class="login-qr-fallback"><div class="login-spinner"></div><strong>正在获取${esc(label)}二维码</strong><p>后台在最小化窗口里打开登录页，二维码出现后会自动显示在这里，不会打扰你。</p></div>`
      : `<div class="login-qr-fallback">
          <strong>${esc(label)}二维码暂未获取到</strong>
          <p>${esc(session.message || text)}</p>
          <p>若多次失败：确认浏览器里能正常打开 ${esc(label)} 登录页，或在 edge://extensions 打开本扩展的 service worker 控制台查看日志。</p>
        </div>`;
  return `<div class="login-block ${st === 'confirmed' ? 'ok' : ''}">
    <div class="login-block-head">
      <div><strong>${esc(label)}</strong><p class="login-status ${st}">${esc(session.message || text)}${session.nickname ? ` · ${esc(session.nickname)}` : ''}</p></div>
      <div class="login-head-actions">
        ${(st === 'waiting' || st === 'scanned' || st === 'expired') ? `<button type="button" class="btn btn-ghost btn-sm" data-act="login-refresh" data-platform="${platform}">刷新二维码</button>` : ''}
        ${(st === 'error' || st === 'dead') ? `<button type="button" class="btn btn-primary btn-sm" data-act="login-start" data-platform="${platform}">重试</button>` : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-act="login-close" data-platform="${platform}">关闭</button>
      </div>
    </div>
    <div class="login-body">${qrHtml}</div>
    ${st === 'confirmed' ? '<p class="login-foot">登录成功，正在自动同步该平台数据…</p>' : '<p class="login-foot">二维码有效期约 5 分钟，失效后会自动刷新；扫码确认后取码窗口会自动关闭。</p>'}
  </div>`;
}

function loginPanelHtml() {
  const keys = Object.keys(loginPanels);
  if (!keys.length) return '';
  const blocks = keys.sort((a, b) => (a === 'yuketang' ? -1 : b === 'yuketang' ? 1 : 0)).map(loginBlockHtml).join('');
  return `<div class="alert-card login-card">
    <div class="login-head">
      <div><strong>扫码登录</strong><p class="login-status">检测到登录态失效，已自动获取二维码；两个平台可同时扫码，互不影响。</p></div>
    </div>
    <div class="login-grid">${blocks}</div>
  </div>`;
}

function ensureLoginPoll() {
  syncLoginTimer();
}

async function loginPollTick() {
  if (loginPollBusy) return;
  loginPollBusy = true;
  try {
    const keys = Object.keys(loginPanels);
    if (!keys.length) {
      syncLoginTimer();
      return;
    }
    let changed = false;
    for (const platform of keys) {
      const entry = loginPanels[platform];
      if (!entry || entry.stopped) continue;
      try {
        const r = await chrome.runtime.sendMessage({ type: 'LOGIN_STATUS', platform });
        // 轮询期间面板可能已被关闭 / 重开 / 刷新，只接受仍属于当前面板的结果
        if (loginPanels[platform] !== entry || entry.stopped) continue;
        if (!r || !r.ok) continue;
        if (r.session) entry.session = r.session;
        const st = r.state || (r.session && r.session.state) || 'starting';
        const sig = loginSessionSig(entry.session, st);
        if (sig !== entry.lastSig) {
          entry.lastSig = sig;
          changed = true;
        }
        if (st === 'starting' && Date.now() - entry.startedAt > 45000) {
          entry.session = { platform, state: 'error', qrImage: '', message: '获取二维码超时（45 秒）。请打开 edge://extensions → 课业罗盘 → service worker 控制台，把 [课业罗盘] 日志发给我们排查。' };
          entry.stopped = true;
          entry.lastSig = loginSessionSig(entry.session, 'error');
          // 清理后台会话与隐藏窗口，避免超时后仍残留最小化窗口
          sendLoginStop(platform);
          toast('获取二维码超时，请在扩展的 service worker 控制台查看日志', 'error');
          changed = true;
          continue;
        }
        if (st === 'confirmed') {
          delete loginPanels[platform];
          autoLoginTried[platform] = false;
          toast(`${PLATFORM_LABEL[platform]}登录成功，开始同步…`, 'ok');
          changed = true;
          triggerSync(platform);
          continue;
        }
        if (st === 'error' || st === 'dead' || st === 'expired') entry.stopped = true;
      } catch (e) { /* ignore */ }
    }
    syncLoginTimer();
    if (changed) render();
  } finally {
    loginPollBusy = false;
  }
}

async function startLoginFlow(platform, auto) {
  if (!hasChrome) {
    if (!auto) toast('预览模式无法扫码登录，请加载扩展后使用', 'error');
    return;
  }
  // 手动发起会递增序号并覆盖此前自动发起的流程；关闭面板同样递增序号使旧回执失效
  const seq = (loginFlowSeq[platform] || 0) + 1;
  loginFlowSeq[platform] = seq;
  loginStarting[platform] = seq;
  if (auto) autoLoginTried[platform] = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'LOGIN_START', platform });
    if (loginFlowSeq[platform] !== seq) return;
    if (!r || !r.ok) {
      const message = (r && r.message) || '发起登录失败';
      const entry = loginPanels[platform];
      if (entry) {
        entry.session = { ...(entry.session || {}), platform, state: 'error', message, qrImage: '' };
        entry.stopped = true;
        entry.lastSig = loginSessionSig(entry.session, 'error');
        syncLoginTimer();
        render();
      }
      if (!auto) toast(message, 'error');
      return;
    }
    if (auto) {
      const src = state && state.sources && state.sources[platform];
      if (!src || src.status !== 'login_required') {
        // 等待回执期间登录态已经恢复，撤销这次自动发起的登录，避免面板“复活”
        sendLoginStop(platform);
        return;
      }
    }
    autoLoginTried[platform] = true;
    const session = { platform, state: 'starting', message: '正在打开登录页并获取二维码…', qrImage: '' };
    loginPanels[platform] = {
      session,
      startedAt: Date.now(),
      stopped: false,
      refreshing: false,
      lastSig: loginSessionSig(session, 'starting'),
    };
    if (!auto) toast(`正在发起${PLATFORM_LABEL[platform] || platform}扫码登录…`, 'ok');
    render();
    ensureLoginPoll();
  } catch (e) {
    if (loginFlowSeq[platform] !== seq) return;
    const message = '发起登录失败：' + (e.message || e) + '（请确认扩展已重新加载到最新版本）';
    const entry = loginPanels[platform];
    if (entry) {
      entry.session = { ...(entry.session || {}), platform, state: 'error', message, qrImage: '' };
      entry.stopped = true;
      entry.lastSig = loginSessionSig(entry.session, 'error');
      syncLoginTimer();
      render();
    }
    if (!auto) toast(message, 'error');
  } finally {
    if (loginStarting[platform] === seq) delete loginStarting[platform];
  }
}

/** 登录态失效时自动发起扫码登录（无需点按钮）；恢复登录 / 同步成功后自动收起扫码卡片 */
function maybeAutoLogin() {
  if (!hasChrome || !state) return;
  let changed = false;
  for (const p of ['yuketang', 'chaoxing']) {
    const src = (state.sources && state.sources[p]) || {};
    if (src.status === 'login_required') {
      if (loginPanels[p]) continue;
      if (autoLoginTried[p]) continue;
      if (loginStarting[p]) continue;
      if (isSyncing()) continue;
      toast(`检测到${PLATFORM_LABEL[p]}登录态失效，正在自动获取扫码二维码…`, 'ok');
      startLoginFlow(p, true);
    } else {
      if (autoLoginTried[p]) autoLoginTried[p] = false;
      if (loginPanels[p]) {
        delete loginPanels[p];
        loginFlowSeq[p] = (loginFlowSeq[p] || 0) + 1;
        sendLoginStop(p);
        changed = true;
      }
    }
  }
  if (changed) {
    syncLoginTimer();
    render();
  }
}

async function refreshLoginFlow(platform) {
  if (!hasChrome) return;
  const entry = loginPanels[platform];
  if (!entry || entry.refreshing) return;
  entry.refreshing = true;
  entry.stopped = false;
  entry.startedAt = Date.now();
  // 立即切到 starting 给用户反馈，随后由 LOGIN_REFRESH 回执与轮询更新真实状态
  entry.session = { ...(entry.session || {}), platform, state: 'starting', qrImage: '', message: '正在刷新二维码…' };
  entry.lastSig = loginSessionSig(entry.session, 'starting');
  syncLoginTimer();
  render();
  try {
    const r = await chrome.runtime.sendMessage({ type: 'LOGIN_REFRESH', platform });
    if (loginPanels[platform] !== entry) return;
    if (r && r.session) {
      const session = r.session;
      const st = r.state || session.state || '';
      if (st === 'confirmed') {
        delete loginPanels[platform];
        autoLoginTried[platform] = false;
        entry.refreshing = false;
        toast(`${PLATFORM_LABEL[platform]}登录成功，开始同步…`, 'ok');
        syncLoginTimer();
        render();
        triggerSync(platform);
        return;
      }
      entry.session = session;
      entry.lastSig = loginSessionSig(session, st);
      entry.stopped = !(st === 'starting' || st === 'waiting' || st === 'scanned');
      if (!r.ok) toast(r.message || '刷新二维码失败', 'error');
      syncLoginTimer();
      render();
    } else {
      const message = (r && r.message) || '刷新二维码失败，请重试';
      entry.session = { ...(entry.session || {}), platform, state: 'error', qrImage: '', message };
      entry.stopped = true;
      entry.lastSig = loginSessionSig(entry.session, 'error');
      toast(message, 'error');
      syncLoginTimer();
      render();
    }
  } catch (e) {
    if (loginPanels[platform] !== entry) return;
    const message = '刷新二维码失败：' + (e.message || e);
    entry.session = { ...(entry.session || {}), platform, state: 'error', qrImage: '', message };
    entry.stopped = true;
    entry.lastSig = loginSessionSig(entry.session, 'error');
    toast(message, 'error');
    syncLoginTimer();
    render();
  } finally {
    if (loginPanels[platform] === entry) entry.refreshing = false;
  }
}

async function closeLoginFlow(platform) {
  loginFlowSeq[platform] = (loginFlowSeq[platform] || 0) + 1;
  delete loginPanels[platform];
  // 用户主动关闭后保持自动登录抑制，直到平台登录态恢复，避免状态变化时面板又被自动弹回来
  autoLoginTried[platform] = true;
  syncLoginTimer();
  render();
  if (hasChrome) {
    try { await chrome.runtime.sendMessage({ type: 'LOGIN_STOP', platform }); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 忽略 / 恢复待办
// ---------------------------------------------------------------------------
async function mutateIgnored(key, restore) {
  if (!key) return;
  if (hasChrome) {
    try {
      const r = await chrome.runtime.sendMessage({ type: restore ? 'RESTORE_TODO' : 'IGNORE_TODO', key });
      if (r && r.ok && r.state) {
        state = r.state;
        afterStateChange();
        toast(restore ? '已恢复该待办' : '已忽略该待办（不计入待办与完成率）', 'ok');
      } else {
        toast((r && r.message) || '操作失败', 'error');
      }
    } catch (e) {
      toast('操作失败：' + (e.message || e), 'error');
    }
  } else {
    const arr = Array.isArray(state.ignored) ? state.ignored.slice() : [];
    if (restore) state.ignored = arr.filter((x) => (typeof x === 'string' ? x : x && x.key) !== key);
    else if (!arr.some((x) => (typeof x === 'string' ? x : x && x.key) === key)) state.ignored = [...arr, { key, at: Date.now() }];
    persistDemo();
    afterStateChange();
    toast(restore ? '已恢复该待办（预览）' : '已忽略该待办（预览）', 'ok');
  }
}

// ---------------------------------------------------------------------------
// 同步状态 UI（侧边栏 / 顶栏 / 横幅）
// ---------------------------------------------------------------------------
function refreshSyncChrome(statsArg) {
  const stats = statsArg || computeStats(state);
  const running = isSyncing();
  const srcYt = state.sources.yuketang || {};
  const srcCx = state.sources.chaoxing || {};
  const statuses = [srcYt.status, srcCx.status];

  let dotCls = 'seed';
  let title = '初始快照';
  let desc = '';
  if (running) {
    dotCls = 'running';
    title = '正在同步…';
    desc = (state.syncStatus && state.syncStatus.message) || '正在打开平台页面读取数据';
  } else if (statuses.includes('login_required')) {
    dotCls = 'login_required';
    title = '需要重新登录';
    const bad = [srcYt.status === 'login_required' ? '雨课堂' : '', srcCx.status === 'login_required' ? '学习通' : ''].filter(Boolean).join(' / ');
    desc = `${bad} 登录状态已失效，请先在浏览器打开对应网站完成登录后重试。`;
  } else if (statuses.includes('error')) {
    dotCls = 'error';
    title = '部分平台同步失败';
    const bad = [srcYt.status === 'error' ? `雨课堂：${srcYt.message || '同步失败'}` : '', srcCx.status === 'error' ? `学习通：${srcCx.message || '同步失败'}` : ''].filter(Boolean).join('；');
    desc = truncate(bad, 72);
  } else if (statuses.includes('partial')) {
    dotCls = 'partial';
    title = '已同步（有提示）';
    desc = `上次同步：${fmtShort(state.syncedAt)} · 雨课堂 ${sourceShort(srcYt)} / 学习通 ${sourceShort(srcCx)}`;
  } else if (statuses.every((s) => s === 'ok')) {
    dotCls = 'ok';
    title = '已是最新';
    desc = `上次同步：${fmtShort(state.syncedAt)} · 两平台均成功`;
  } else if (statuses.every((s) => s === 'seed')) {
    dotCls = 'seed';
    title = '初始快照';
    desc = `数据采集于 ${fmtShort(state.seededAt)}｜点击同步获取最新数据`;
  } else {
    dotCls = 'seed';
    title = '部分为初始快照';
    desc = `雨课堂 ${sourceShort(srcYt)} · 学习通 ${sourceShort(srcCx)}`;
  }

  const dot = $('#sideDot');
  if (dot) dot.className = 'pulse-dot ' + dotCls;
  const tEl = $('#sideSyncTitle');
  if (tEl) tEl.textContent = title;
  const dEl = $('#sideSyncDesc');
  if (dEl) dEl.textContent = desc;
  const sideBtn = $('#sideSyncBtn');
  if (sideBtn) {
    sideBtn.disabled = running;
    sideBtn.classList.toggle('is-busy', running);
    const sp = sideBtn.querySelector('span');
    if (sp) sp.textContent = running ? '同步中…' : '立即同步';
    const ico = sideBtn.querySelector('.ico');
    if (ico) ico.classList.toggle('spin', running);
  }
  const topBtn = $('#topSyncBtn');
  if (topBtn) {
    topBtn.disabled = running;
    topBtn.classList.toggle('is-busy', running);
    const lbl = $('#topSyncLabel');
    if (lbl) lbl.textContent = running ? '同步中…' : '同步数据';
  }
  const banner = $('#syncBanner');
  if (banner) {
    banner.hidden = !running;
    const msg = $('#syncBannerMsg');
    if (msg && running) msg.textContent = (state.syncStatus && state.syncStatus.message) || '正在打开平台页面读取数据…';
  }
  const foot = $('#footSource');
  if (foot) foot.textContent = `数据来源：雨课堂（${sourceShort(srcYt)}） · 学习通（${sourceShort(srcCx)}）`;
}

// ---------------------------------------------------------------------------
// 总渲染
// ---------------------------------------------------------------------------
function currentViewFromHash() {
  const h = (location.hash || '#overview').replace(/^#\/?/, '');
  return VALID_VIEWS.includes(h) ? h : 'overview';
}

function render() {
  if (!state) return;
  lastRenderDateKey = dayKeyOf(Date.now());
  const stats = computeStats(state);

  $$('#nav .nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === ui.view));
  const badge = $('#navTodoBadge');
  if (badge) {
    badge.textContent = String(stats.officialPending);
    badge.classList.toggle('zero', stats.officialPending === 0);
  }
  const nc = $('#navCourseCount');
  if (nc) nc.textContent = String(stats.courses.yuketang + stats.courses.chaoxing);

  const meta = VIEW_META[ui.view] || VIEW_META.overview;
  const te = $('#topEyebrow');
  const tt = $('#topTitle');
  if (te) te.textContent = meta.eyebrow;
  if (tt) tt.textContent = meta.title;
  document.title = `${meta.title} · 课业罗盘`;

  const showSearch = ['todos', 'courses', 'insights'].includes(ui.view);
  const showPlatform = ['todos', 'insights'].includes(ui.view);
  const sw = $('#searchWrap');
  if (sw) sw.hidden = !showSearch;
  if (showSearch) {
    const inp = $('#searchInput');
    if (inp) inp.placeholder = meta.placeholder;
  }
  const pf = $('#platformFilter');
  if (pf) {
    pf.hidden = !showPlatform;
    $$('button', pf).forEach((b) => b.classList.toggle('active', b.dataset.platform === ui.platform));
  }

  refreshSyncChrome(stats);
  renderView(stats);
  if (drawer) renderDrawer();
}

function escCssAttr(s) {
  return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
function viewFocusSelector(el) {
  if (!el || el === document.body) return '';
  if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return '#' + el.id;
  const parts = [];
  for (const attr of ['data-act', 'data-key', 'data-platform', 'data-tab', 'data-filter', 'data-course-id', 'data-drawer-tab']) {
    if (el.hasAttribute && el.hasAttribute(attr)) parts.push(`[${attr}="${escCssAttr(el.getAttribute(attr))}"]`);
  }
  if (el.name) parts.push(`[name="${escCssAttr(el.name)}"]`);
  if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox') && el.value) {
    parts.push(`[value="${escCssAttr(el.value)}"]`);
  }
  if (!parts.length && el.tagName === 'A' && el.hasAttribute && el.hasAttribute('href')) {
    return `a[href="${escCssAttr(el.getAttribute('href'))}"]`;
  }
  return parts.length ? parts.join('') : '';
}

function renderView(statsArg) {
  const stats = statsArg || computeStats(state);
  const root = $('#viewRoot');
  if (!root) return;
  let html = '';
  if (ui.view === 'overview') html = renderOverview(stats);
  else if (ui.view === 'todos') html = renderTodos(stats);
  else if (ui.view === 'courses') html = renderCourses(stats);
  else if (ui.view === 'insights') html = renderInsights(stats);
  else html = renderSettings(stats);
  const fullHtml = staleBackendHtml() + html;
  const sig = ui.view + '\n' + fullHtml;
  // 内容未变时不重写 DOM，避免无意义地打断焦点、下拉框和滚动位置
  if (sig === lastViewSig && root.childNodes.length) return;

  const activeEl = document.activeElement && root.contains(document.activeElement) ? document.activeElement : null;
  const selector = activeEl ? viewFocusSelector(activeEl) : '';
  let selStart = null;
  let selEnd = null;
  if (activeEl && typeof activeEl.selectionStart === 'number') {
    try { selStart = activeEl.selectionStart; selEnd = activeEl.selectionEnd; } catch (e) { /* ignore */ }
  }
  const scrollX = window.scrollX;
  const scrollY = window.scrollY;
  const rootScrollTop = root.scrollTop;
  const rootScrollLeft = root.scrollLeft;

  root.innerHTML = fullHtml;
  lastViewSig = sig;

  if (root.scrollTop !== rootScrollTop) root.scrollTop = rootScrollTop;
  if (root.scrollLeft !== rootScrollLeft) root.scrollLeft = rootScrollLeft;
  if (selector) {
    const nextEl = root.querySelector(selector);
    if (nextEl && typeof nextEl.focus === 'function') {
      try {
        nextEl.focus({ preventScroll: true });
        if (selStart != null && typeof nextEl.setSelectionRange === 'function') nextEl.setSelectionRange(selStart, selEnd);
      } catch (e) { /* ignore */ }
    }
  }
  if (window.scrollX !== scrollX || window.scrollY !== scrollY) window.scrollTo(scrollX, scrollY);
}

// 后台 Service Worker 版本过旧时（例如扩展更新后没重新加载），给出明确指引
function staleBackendHtml() {
  if (!hasChrome || !backendVersion || backendVersion === EXPECT_VERSION) return '';
  return `<div class="alert-card" style="border-left-color:var(--danger)">
    <div>
      <strong>后台程序是旧版本（v${esc(backendVersion)}），忽略 / 扫码登录等新功能不可用</strong>
      <p>请到 edge://extensions（或 chrome://extensions）对「课业罗盘」点「重新加载」，确认版本号变为 v${EXPECT_VERSION}，然后关闭本页并重新打开看板。</p>
    </div>
  </div>`;
}

function afterStateChange() {
  if (!state) return;
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  const running = !!(state.syncStatus && state.syncStatus.running);
  if (wasRunning && !running && !syncBusy && state.syncStatus) {
    const ss = state.syncStatus;
    toast(ss.ok ? (ss.partial ? '自动同步完成：部分平台未成功' : '自动同步完成，数据已更新') : '自动同步未成功，请检查登录状态', ss.ok ? (ss.partial ? 'error' : 'ok') : 'error');
  }
  wasRunning = running;
  applyTheme();
  render();
  maybeAutoLogin();
}

// ---------------------------------------------------------------------------
// 通用片段
// ---------------------------------------------------------------------------
function ringSvg(pct, size, stroke, id) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = (size - stroke) / 2 - 4;
  const c = 2 * Math.PI * r;
  const off = c * (1 - p / 100);
  const cx = size / 2;
  return `<svg viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f8067"/><stop offset=".58" stop-color="#57b896"/><stop offset="1" stop-color="#e3ae4a"/></linearGradient></defs>
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="var(--track)" stroke-width="${stroke}"/>
    <circle class="ring-fill" cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="url(#${id})" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 ${cx} ${cx})"/>
  </svg>`;
}

function courseProgress(c) {
  if (c.platform === 'yuketang') return Math.max(0, Math.min(100, Math.round(Number(c.progress) || 0)));
  const s = courseSummary(c);
  if (s.pointsTotal) return Math.max(0, Math.min(100, Math.round((s.pointsDone / s.pointsTotal) * 100)));
  return Math.max(0, Math.min(100, Math.round(Number(c.taskProgress) || 0)));
}
function pendingMapOf(stats) {
  const m = new Map();
  for (const t of stats.officialTodos) {
    const k = `${t.platform}:${t.courseId}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}
function emptyHtml(title, text) {
  return `<div class="empty"><span class="empty-ico">${ICON_EMPTY}</span><strong>${esc(title)}</strong><span>${esc(text || '')}</span></div>`;
}
function platformTag(p) {
  return `<span class="tag ${p === 'yuketang' ? 'tag-yt' : 'tag-cx'}">${PLATFORM_LABEL[p] || p}</span>`;
}

// 单条待办卡片（总览 / 待办清单共用）；mode='ignored' 时展示「已忽略」样式与恢复按钮
function todoRowHtml(t, mode) {
  const isIgnored = mode === 'ignored';
  const overdue = !isIgnored && !!(t.deadlineMs && t.deadlineMs < Date.now());
  const char = t.category === 'assignment' ? (t.platform === 'chaoxing' ? '作' : '考') : t.category === 'discussion' ? '讨' : t.category === 'classroom' ? '堂' : '告';
  let deadlineBlock;
  if (t.deadlineMs) {
    const c = countdownInfo(t.deadlineMs);
    deadlineBlock = `<div class="deadline" title="${fmtFull(t.deadlineMs)} 截止"><span class="countdown tone-${c.tone}" data-deadline="${t.deadlineMs}">${c.text}</span><span class="deadline-date">${fmtDateTime(t.deadlineMs)} 截止</span></div>`;
  } else {
    deadlineBlock = `<span class="countdown tone-none">${t.category === 'announcement' ? '' : '无截止时间'}</span>`;
  }
  let extra = '';
  if (t.category === 'announcement') {
    const atts = (t.attachments || []).slice(0, 4);
    if (atts.length) {
      extra = `<div class="att-list">${atts.map((f) => f.url ? `<button type="button" class="att-chip link" data-act="ext" data-url="${esc(f.url)}">${ICON_CLIP}${esc(f.name)}</button>` : `<span class="att-chip">${ICON_CLIP}${esc(f.name)}</span>`).join('')}</div>`;
    }
  }
  const metaParts = [];
  if (t.courseTeacher) metaParts.push(esc(t.courseTeacher));
  if (t.publisher && t.publisher !== t.courseTeacher) metaParts.push('发布人 ' + esc(t.publisher));
  if (t.statusLabel) metaParts.push(esc(t.statusLabel));
  if (isIgnored && t.ignoredAt) metaParts.push('忽略于 ' + fmtDateTime(t.ignoredAt));
  else if (t.detail) metaParts.push(esc(t.detail));
  const btnLabel = todoActionLabel(t);
  return `<article class="todo-row ${overdue ? 'is-overdue' : ''} ${isIgnored ? 'is-ignored' : ''}">
    <span class="todo-ico ${t.category}">${char}</span>
    <div class="todo-main">
      <div class="todo-tags">${platformTag(t.platform)}<span class="tag tag-soft">${esc(t.typeLabel || '任务')}</span>${t.courseName ? `<span class="tag tag-soft">${esc(t.courseName)}</span>` : ''}${isIgnored ? '<span class="tag tag-gold">已忽略</span>' : ''}</div>
      <h4 class="todo-title">${esc(t.title || '（无标题）')}</h4>
      ${metaParts.length ? `<p class="todo-meta">${metaParts.join(' · ')}</p>` : ''}
      ${extra}
    </div>
    <div class="todo-right">
      ${deadlineBlock}
      <div class="todo-actions">
        ${t.url && !isIgnored ? `<button type="button" class="btn btn-ghost btn-sm" data-act="ext" data-url="${esc(t.url)}">${btnLabel} ↗</button>` : ''}
        ${isIgnored
          ? `<button type="button" class="btn btn-ghost btn-sm" data-act="restore-todo" data-key="${esc(t.key)}">恢复</button>`
          : `<button type="button" class="btn btn-ghost btn-sm btn-ignore" data-act="ignore-todo" data-key="${esc(t.key)}" title="忽略：不再计入待办清单与完成率，可在「已忽略」中恢复">忽略</button>`}
      </div>
    </div>
  </article>`;
}

// ---------------------------------------------------------------------------
// 总览视图
// ---------------------------------------------------------------------------
function renderOverview(stats) {
  const now = Date.now();
  const pending = stats.officialTodos;
  const overdue = pending.filter((t) => t.deadlineMs && t.deadlineMs < now).length;
  const soon = pending.filter((t) => t.deadlineMs && t.deadlineMs >= now && t.deadlineMs - now <= 3 * 86400000).length;
  const ytCourses = state.platforms.yuketang?.courses || [];
  const cxCourses = state.platforms.chaoxing?.courses || [];
  const srcYt = state.sources.yuketang || {};
  const srcCx = state.sources.chaoxing || {};
  const name = state.user?.name || '同学';
  const pendingMap = pendingMapOf(stats);
  const totalCourses = ytCourses.length + cxCourses.length;

  // ---- 警示：同步失败 / 需要登录 ----
  const alerts = [];
  const syncing = isSyncing();
  for (const p of ['yuketang', 'chaoxing']) {
    const src = state.sources[p] || {};
    if (src.status === 'login_required' || src.status === 'error') {
      const needLogin = src.status === 'login_required';
      if (needLogin && syncing) {
        alerts.push(`<div class="alert-card muted">
          <div>
            <strong>${PLATFORM_LABEL[p]} 登录态待确认</strong>
            <p>正在同步数据，登录状态会在同步完成后刷新；若仍未登录，扫码登录卡片会出现在这里。</p>
          </div>
        </div>`);
        continue;
      }
      alerts.push(`<div class="alert-card">
        <div>
          <strong>${PLATFORM_LABEL[p]}${needLogin ? '需要重新登录' : '同步失败'}</strong>
          <p>${esc(src.message || '')}${src.at ? `（${fmtShort(src.at)} 尝试同步，当前展示的是上一次成功的数据）` : ''}</p>
        </div>
        <div class="alert-actions">
          ${needLogin ? `<button type="button" class="btn btn-primary btn-sm" data-act="login-start" data-platform="${p}">${PLATFORM_LABEL[p]}扫码登录</button>` : ''}
          <button type="button" class="btn btn-danger-soft btn-sm" data-act="sync-platform" data-platform="${p}">重试${PLATFORM_LABEL[p]}</button>
        </div>
      </div>`);
    }
  }
  const alertHtml = alerts.join('') + loginPanelHtml();

  // ---- Hero ----
  const sub = pending.length
    ? `两平台共 <b>${stats.officialTotal}</b> 项官方学习任务，已完成 <b>${stats.officialDone}</b> 项，还有 <b class="coral">${pending.length}</b> 项待处理${overdue ? `（其中 <b class="danger">${overdue}</b> 项已过截止）` : ''}${soon ? `，<b>${soon}</b> 项将在 3 天内截止` : ''}。`
    : stats.officialTotal
      ? `两平台共 <b>${stats.officialTotal}</b> 项官方学习任务，已全部完成，干得漂亮。`
      : '还没有官方任务数据，点击右上角「同步数据」读取两平台最新进度。';
  const hero = `<section class="hero">
    <div class="hero-main">
      <p class="hero-eyebrow">${esc(dateLine(now))}</p>
      <h2 class="hero-title">${esc(name)}，${greeting(now)}</h2>
      <p class="hero-sub">${sub}</p>
      <div class="hero-chips">
        <span class="chip chip-yt">雨课堂 · ${ytCourses.length} 门 · ${esc(sourceShort(srcYt))}</span>
        <span class="chip chip-cx">学习通 · ${cxCourses.length} 门 · ${esc(sourceShort(srcCx))}</span>
        ${stats.classroomTodos.length ? `<span class="chip alert">课堂未签到 ${stats.classroomTodos.length}</span>` : ''}
        ${stats.announcements.hints ? `<span class="chip alert">公告含行动要求 ${stats.announcements.hints}</span>` : ''}
      </div>
      <div class="hero-minis">
        <div class="mini"><span>官方待办</span><b>${pending.length}</b></div>
        <div class="mini"><span>已过截止</span><b class="${overdue ? 'c-danger' : ''}">${overdue}</b></div>
        <div class="mini"><span>课堂未签到</span><b>${stats.classroomTodos.length}</b></div>
        <div class="mini"><span>公告提醒</span><b>${stats.announcementTodos.length}</b></div>
      </div>
    </div>
    <div class="hero-ring">
      ${ringSvg(stats.officialRate, 176, 12, 'ringHero')}
      <div class="ring-center"><b>${stats.officialRate}<small>%</small></b><span>官方任务完成率</span></div>
    </div>
  </section>`;

  // ---- 四张统计卡 ----
  const cards = [
    { p: 'yuketang', label: '雨课堂 · 作业与考核', done: stats.ytAssignments.done, total: stats.ytAssignments.total, pending: stats.ytAssignments.pending, cls: '' },
    { p: 'yuketang', label: '雨课堂 · 讨论区', done: stats.ytDiscussions.done, total: stats.ytDiscussions.total, pending: stats.ytDiscussions.pending, cls: '' },
    { p: 'chaoxing', label: '学习通 · 作业', done: stats.cxWorks.done, total: stats.cxWorks.total, pending: stats.cxWorks.pending, cls: 'cx' },
    { p: 'chaoxing', label: '学习通 · 教师讨论', done: stats.cxDiscussions.done, total: stats.cxDiscussions.total, pending: stats.cxDiscussions.pending, cls: 'cx' },
  ];
  const statCards = cards.map((c) => {
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 100;
    return `<button type="button" class="stat-card ${c.cls}" data-act="goto-todo" data-platform="${c.p}">
      <div class="stat-top"><span class="stat-label">${c.label}</span>${platformTag(c.p)}</div>
      <div class="stat-value"><b>${c.done}</b><span>/ ${c.total} 已完成</span></div>
      <div class="bar ${c.cls}"><i style="width:${pct}%"></i></div>
      <div class="stat-foot"><span>${c.pending > 0 ? `<span class="pending">待处理 ${c.pending} 项</span>` : `<span class="done-all">全部完成</span>`}</span><span>${pct}%</span></div>
    </button>`;
  }).join('');
  const statGrid = `<section class="stat-grid">${statCards}</section>`;

  // ---- 平台对照 ----
  let ytAnnTotal = 0, ytAnnRead = 0, ytAnnUnread = 0;
  for (const c of ytCourses) {
    for (const a of c.announcements || []) {
      ytAnnTotal += 1;
      if (a.read === true) ytAnnRead += 1;
      else if (a.read === false) ytAnnUnread += 1;
    }
  }
  let cxPointsDone = 0, cxPointsTotal = 0, cxChapDone = 0, cxChapTotal = 0;
  for (const c of cxCourses) {
    cxPointsDone += Number(c.pointsDone) || 0;
    cxPointsTotal += Number(c.pointsTotal) || 0;
    const sm = courseSummary(c);
    cxChapDone += sm.chaptersDone;
    cxChapTotal += sm.chaptersTotal;
  }
  const ytOfficialDone = stats.ytAssignments.done + stats.ytDiscussions.done;
  const ytOfficialTotal = stats.ytAssignments.total + stats.ytDiscussions.total;
  const cxOfficialDone = stats.cxWorks.done + stats.cxDiscussions.done;
  const cxOfficialTotal = stats.cxWorks.total + stats.cxDiscussions.total;
  const cmpRow = (k, done, total, cls) => {
    const pct = total ? Math.round((done / total) * 100) : 100;
    return `<div class="cmp-row"><span class="k">${k}</span><div class="bar thin ${cls}"><i style="width:${pct}%"></i></div><span class="v">${done}/${total}</span></div>`;
  };
  const comparePanel = `<div class="panel">
    <div class="panel-head">
      <div><h3 class="panel-title"><span class="dot emerald"></span>平台对照</h3><p class="panel-sub">官方任务完成情况与课程过程数据</p></div>
    </div>
    <div class="cmp-block">
      <div class="cmp-head"><h4>雨课堂 <span class="tag tag-yt">${ytCourses.length} 门</span></h4><span>官方任务 ${ytOfficialDone}/${ytOfficialTotal}</span></div>
      ${cmpRow('作业与考核', stats.ytAssignments.done, stats.ytAssignments.total, '')}
      ${cmpRow('讨论区', stats.ytDiscussions.done, stats.ytDiscussions.total, '')}
      ${cmpRow('课堂活动', stats.classrooms.done, stats.classrooms.total, 'gold')}
      ${cmpRow('公告已读', ytAnnRead, ytAnnTotal, 'blue')}
      <p class="cmp-note">公告共 ${ytAnnTotal} 条（${ytAnnUnread} 条未读 / 已读状态未知 ${Math.max(0, ytAnnTotal - ytAnnRead - ytAnnUnread)} 条），其中 ${stats.announcements.hints} 条正文提到了具体任务。</p>
    </div>
    <div class="cmp-block">
      <div class="cmp-head"><h4>学习通 <span class="tag tag-cx">${cxCourses.length} 门</span></h4><span>官方任务 ${cxOfficialDone}/${cxOfficialTotal}</span></div>
      ${cmpRow('作业', stats.cxWorks.done, stats.cxWorks.total, 'cx')}
      ${cmpRow('教师讨论', stats.cxDiscussions.done, stats.cxDiscussions.total, 'cx')}
      ${cmpRow('章节完成', cxChapDone, cxChapTotal, 'blue')}
      ${cmpRow('任务点', cxPointsDone, cxPointsTotal, 'gold')}
      <p class="cmp-note">课程讨论共 ${stats.cxDiscussions.total + stats.cxStudentTopics} 条，其中教师话题 ${stats.cxDiscussions.total} 条计为官方任务，同学话题 ${stats.cxStudentTopics} 条不计入；考试 ${cxCourses.reduce((n, c) => n + (c.exams || []).length, 0)} 场、课堂任务 ${cxCourses.reduce((n, c) => n + (c.tasks || []).length, 0)} 个。</p>
    </div>
  </div>`;

  // ---- 优先处理 ----
  const priorityPanel = `<div class="panel">
    <div class="panel-head">
      <div><h3 class="panel-title"><span class="dot"></span>优先处理</h3><p class="panel-sub">按截止时间排序的官方待办（作业 / 考核 / 教师讨论）</p></div>
      <a class="panel-link" href="#todos">全部 ${pending.length} 项 →</a>
    </div>
    ${pending.length ? `<div class="todo-list">${pending.slice(0, 5).map((t) => todoRowHtml(t)).join('')}</div>${pending.length > 5 ? `<p class="more-note">还有 ${pending.length - 5} 项待办未展示，<a class="panel-link" href="#todos">去待办清单查看 →</a></p>` : ''}` : emptyHtml('官方待办已清空', '两平台的作业、考核与教师讨论都已完成。')}
  </div>`;

  const overviewGrid = `<section class="overview-grid">${priorityPanel}${comparePanel}</section>`;

  // ---- 公告里的任务提醒 ----
  const hintHtml = stats.announcementTodos.length
    ? `<div class="alert-card gold">
        <span class="todo-ico announcement">告</span>
        <div>
          <strong>公告里提到的任务（仅作提醒，不计入完成率）</strong>
          ${stats.announcementTodos.map((t) => `<p class="hint-line"><b>${esc(t.courseName)}</b> · ${esc(t.title)}：${esc(truncate(t.detail, 130))}${t.url ? ` <button type="button" class="link-btn" data-act="ext" data-url="${esc(t.url)}">查看公告 ↗</button>` : ''}</p>`).join('')}
        </div>
      </div>`
    : '';

  // ---- 课程进度 ----
  const sorted = [...cxCourses.map((c) => ({ c, p: 'chaoxing', i: cxCourses.indexOf(c) })), ...ytCourses.map((c) => ({ c, p: 'yuketang', i: ytCourses.indexOf(c) }))]
    .sort((a, b) => {
      const pa = pendingMap.get(`${a.p}:${a.c.courseId}`) || 0;
      const pb = pendingMap.get(`${b.p}:${b.c.courseId}`) || 0;
      if (pa !== pb) return pb - pa;
      return courseProgress(a.c) - courseProgress(b.c);
    });
  const topCourses = sorted.slice(0, 8);
  const coursePanel = `<div class="panel">
    <div class="panel-head">
      <div><h3 class="panel-title"><span class="dot emerald"></span>课程进度</h3><p class="panel-sub">有待办的课程排在前面 · 共 ${totalCourses} 门课程</p></div>
      <a class="panel-link" href="#courses">全部课程 →</a>
    </div>
    ${topCourses.length ? `<div class="mini-course-grid">${topCourses.map(({ c, p }) => miniCourseHtml(c, p, pendingMap)).join('')}</div>` : emptyHtml('暂无课程', '同步数据后这里会显示两平台的课程进度。')}
  </div>`;

  // ---- 警告 ----
  const warnHtml = stats.warnings.length
    ? `<div class="alert-card gold"><div><strong>部分数据读取不完整（${stats.warnings.length} 项提示）</strong><ul>${stats.warnings.slice(0, 6).map((w) => `<li>${esc(w)}</li>`).join('')}${stats.warnings.length > 6 ? `<li>…以及另外 ${stats.warnings.length - 6} 项，完整内容见设置页或重新同步</li>` : ''}</ul></div></div>`
    : '';

  return `${alertHtml}${hero}${statGrid}${overviewGrid}${hintHtml}${coursePanel}${warnHtml}`;
}

function miniCourseHtml(c, p, pendingMap) {
  const pct = courseProgress(c);
  const pending = pendingMap.get(`${p}:${c.courseId}`) || 0;
  const note = p === 'yuketang'
    ? (c.unitTotal ? `任务点 ${c.unitDone}/${c.unitTotal}` : `得分 ${c.score ?? 0}`)
    : `任务点 ${c.pointsDone ?? '—'}/${c.pointsTotal ?? '—'}`;
  return `<button type="button" class="mini-course" data-act="open-course" data-course-id="${esc(courseIdOf(c))}">
    <div class="mini-course-top"><span class="tag ${p === 'yuketang' ? 'tag-yt' : 'tag-cx'}">${PLATFORM_LABEL[p]}</span>${pending ? `<span class="pending-chip">待办 ${pending}</span>` : `<span class="pending-chip zero">无待办</span>`}</div>
    <h4>${esc(c.name)}</h4>
    <p>${esc(c.teacher || '教师未标注')}${c.className ? ' · ' + esc(c.className) : ''}</p>
    <div class="bar thin ${p === 'chaoxing' ? 'cx' : ''}"><i style="width:${pct}%"></i></div>
    <div class="mini-course-foot"><span>进度 <b>${pct}%</b></span><span>${esc(note)}</span></div>
  </button>`;
}

// ---------------------------------------------------------------------------
// 待办清单视图
// ---------------------------------------------------------------------------
function renderTodos(stats) {
  const all = stats.todos;
  const tabs = [
    { id: 'official', label: '官方待办', count: all.official.length, hint: '作业、考核与教师讨论，计入完成率统计；已过截止但仍未完成的任务也会列出。' },
    { id: 'classroom', label: '课堂活动', count: all.classroom.length, hint: '雨课堂课堂活动未签到（签到、课堂练习等），不计入官方完成率，但可能影响平时分。' },
    { id: 'announcement', label: '公告提醒', count: all.announcements.length, hint: '公告正文中提到「上传 / 提交 / 截止」等行动要求的条目，仅作提醒，不计入完成率。' },
    { id: 'ignored', label: '已忽略', count: all.ignored.length, hint: '被忽略的任务不再计入待办清单与完成率分母；点「恢复」可放回待办。' },
  ];
  const cur = tabs.find((x) => x.id === ui.todoTab) || tabs[0];
  let list = cur.id === 'official' ? all.official.slice()
    : cur.id === 'classroom' ? all.classroom.slice()
    : cur.id === 'announcement' ? all.announcements.slice()
    : all.ignored.slice();
  if (cur.id === 'announcement') list.sort((a, b) => (b.publishedMs || 0) - (a.publishedMs || 0));
  if (cur.id === 'ignored') list.sort((a, b) => (b.ignoredAt || 0) - (a.ignoredAt || 0));
  if (ui.platform !== 'all') list = list.filter((x) => x.platform === ui.platform);
  const q = ui.query.trim().toLowerCase();
  if (q) list = list.filter((x) => [x.title, x.courseName, x.courseTeacher, x.typeLabel, x.statusLabel, x.detail, x.publisher].filter(Boolean).join(' ').toLowerCase().includes(q));
  const filtered = ui.platform !== 'all' || !!q;

  const tabbar = `<div class="tabbar">${tabs.map((tb) => `<button type="button" class="tab ${tb.id === cur.id ? 'active' : ''} ${tb.id === 'announcement' ? 'tab-coral' : ''}" data-act="todo-tab" data-tab="${tb.id}">${tb.label}<span class="tab-n">${tb.count}</span></button>`).join('')}</div>`;
  const summary = `<span class="filter-summary">${ui.platform !== 'all' ? PLATFORM_LABEL[ui.platform] + ' · ' : ''}${q ? `“${esc(ui.query.trim())}” · ` : ''}共 ${list.length} 项${filtered ? ` <button type="button" class="link-btn" data-act="clear-filter">清除筛选</button>` : ''}</span>`;

  let body;
  if (!list.length) {
    const emptyTitle = filtered ? '没有符合条件的待办' : cur.id === 'official' ? '官方待办已清空' : cur.id === 'classroom' ? '没有待签到的课堂活动' : cur.id === 'ignored' ? '没有已忽略的任务' : '公告里没有发现需要行动的任务';
    const emptyText = filtered ? '试试更换关键词或切换平台筛选。' : cur.id === 'official' ? '两平台的作业、考核与教师讨论都已完成，保持住。' : cur.id === 'classroom' ? '雨课堂课堂活动均已签到，或当前账号暂无课堂活动记录。' : cur.id === 'ignored' ? '在任意待办行点「忽略」后，任务会收进这里（不计入完成率）。' : '公告正文未出现「上传 / 提交 / 截止」等关键词，可到「讨论与公告」查看全部公告。';
    body = emptyHtml(emptyTitle, emptyText);
  } else {
    body = `<div class="todo-list">${list.map((t) => todoRowHtml(t, cur.id === 'ignored' ? 'ignored' : undefined)).join('')}</div>`;
  }

  return `<div class="view-head">${tabbar}${summary}</div>
    <p class="view-note">${cur.hint}</p>
    ${body}`;
}

// ---------------------------------------------------------------------------
// 我的课程视图
// ---------------------------------------------------------------------------
function courseCardHtml(c, p, pendingMap) {
  const s = courseSummary(c);
  const pct = courseProgress(c);
  const pending = pendingMap.get(`${p}:${c.courseId}`) || 0;
  let statsHtml = '';
  let note = '';
  if (p === 'yuketang') {
    statsHtml = `<div><b>${s.assignmentsDone}<em>/${s.assignmentsTotal}</em></b><span>作业考核</span></div>
      <div><b>${s.discussionsDone}<em>/${s.discussionsTotal}</em></b><span>讨论评论</span></div>
      <div><b>${s.classroomsDone}<em>/${s.classroomsTotal}</em></b><span>课堂活动</span></div>`;
    note = c.unitTotal ? `任务点 ${c.unitDone}/${c.unitTotal} · 得分 ${c.score ?? 0}` : `学习进度 ${pct}%`;
    if (c.error && !s.hasContent) note = '部分数据读取失败，可重新同步';
  } else {
    statsHtml = `<div><b>${s.worksDone}<em>/${s.worksTotal}</em></b><span>作业提交</span></div>
      <div><b>${s.chaptersDone}<em>/${s.chaptersTotal}</em></b><span>章节完成</span></div>
      <div><b>${s.teacherTopicsDone}<em>/${s.teacherTopicsTotal}</em></b><span>教师讨论</span></div>`;
    note = `任务点 ${c.pointsDone ?? '—'}/${c.pointsTotal ?? '—'} · 考试 ${s.examsTotal} · 任务 ${s.tasksTotal}`;
  }
  return `<article class="course-card ${p === 'chaoxing' ? 'cx' : ''}" data-act="open-course" data-course-id="${esc(courseIdOf(c))}" tabindex="0" role="button" aria-label="查看《${esc(c.name)}》详情">
    <div class="course-top">${platformTag(p)}${pending ? `<span class="pending-chip">${pending} 项待办</span>` : `<span class="pending-chip zero">无待办</span>`}</div>
    <h3>${esc(c.name)}</h3>
    <p class="course-teacher">${esc(c.teacher || '教师未标注')}${c.className ? ` · ${esc(c.className)}` : ''}</p>
    <div class="course-progress-row"><div class="bar ${p === 'chaoxing' ? 'cx' : ''}"><i style="width:${pct}%"></i></div><span class="course-pct">${pct}<small>%</small></span></div>
    <div class="course-stats">${statsHtml}</div>
    <div class="course-foot"><span class="note">${esc(note)}</span><span class="arrow">查看详情 →</span></div>
  </article>`;
}

function renderCourses(stats) {
  const ytCourses = state.platforms.yuketang?.courses || [];
  const cxCourses = state.platforms.chaoxing?.courses || [];
  const pendingMap = pendingMapOf(stats);
  const all = [
    ...ytCourses.map((c, i) => ({ c, p: 'yuketang', i })),
    ...cxCourses.map((c, i) => ({ c, p: 'chaoxing', i: 1000 + i })),
  ];
  let items = all.filter(({ p }) => ui.courseFilter === 'all' || ui.courseFilter === p);
  const q = ui.query.trim().toLowerCase();
  if (q) items = items.filter(({ c }) => [c.name, c.teacher, c.className].filter(Boolean).join(' ').toLowerCase().includes(q));
  const rankOf = (x) => {
    const p = pendingMap.get(`${x.p}:${x.c.courseId}`) || 0;
    return p > 0 ? 0 : 1;
  };
  items.sort((a, b) => {
    const ra = rankOf(a), rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    const pa = pendingMap.get(`${a.p}:${a.c.courseId}`) || 0, pb = pendingMap.get(`${b.p}:${b.c.courseId}`) || 0;
    if (pa !== pb) return pb - pa;
    if (ui.courseFilter === 'all') {
      const ga = courseProgress(a.c), gb = courseProgress(b.c);
      if (ga !== gb) return ga - gb;
    }
    return a.i - b.i;
  });

  const tabs = [
    { id: 'all', label: '全部课程', n: all.length },
    { id: 'yuketang', label: '雨课堂', n: ytCourses.length },
    { id: 'chaoxing', label: '学习通', n: cxCourses.length },
  ];
  const tabbar = `<div class="tabbar">${tabs.map((tb) => `<button type="button" class="tab ${tb.id === ui.courseFilter ? 'active' : ''}" data-act="course-filter" data-filter="${tb.id}">${tb.label}<span class="tab-n">${tb.n}</span></button>`).join('')}</div>`;
  const filtered = ui.courseFilter !== 'all' || !!q;
  const summary = `<span class="filter-summary">${q ? `“${esc(ui.query.trim())}” · ` : ''}共 ${items.length} 门${filtered ? ` <button type="button" class="link-btn" data-act="clear-filter">清除筛选</button>` : ''}</span>`;

  const body = items.length
    ? `<div class="course-grid">${items.map(({ c, p }) => courseCardHtml(c, p, pendingMap)).join('')}</div>`
    : emptyHtml('没有找到匹配的课程', '试试更换关键词，或切换上方平台筛选。');

  return `<div class="view-head">${tabbar}${summary}</div>
    <p class="view-note">点击任意课程卡片，可查看章节与任务点明细、作业 / 考核、讨论区与公告；进度与待办数来自最近一次同步。</p>
    ${body}`;
}

// ---------------------------------------------------------------------------
// 讨论与公告视图
// ---------------------------------------------------------------------------
function renderInsights(stats) {
  const q = ui.query.trim().toLowerCase();
  const pf = ui.platform;
  const ytCourses = state.platforms.yuketang?.courses || [];
  const cxCourses = state.platforms.chaoxing?.courses || [];

  // ---- 讨论 ----
  const discussions = [];
  for (const c of ytCourses) {
    for (const t of c.discussions || []) {
      discussions.push({
        platform: 'yuketang', course: c, t, done: !!t.iCommented, neutral: false,
        pendingLabel: '我未评论', doneLabel: '我评论了',
        time: t.publishTimeMs || 0, author: '',
        search: [t.title, c.name, t.contentSnippet, ...(t.myComments || []).map((m) => m.text)].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  for (const c of cxCourses) {
    for (const t of c.discussions || []) {
      const neutral = !t.isTeacherTopic;
      discussions.push({
        platform: 'chaoxing', course: c, t, done: !!t.iReplied, neutral,
        pendingLabel: '我未回复', doneLabel: '我回复了',
        time: t.createTimeMs || 0, author: t.author || '',
        search: [t.title, c.name, t.author, t.contentSnippet, t.myReply && t.myReply.text].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  let dList = discussions.filter((d) => pf === 'all' || d.platform === pf);
  if (q) dList = dList.filter((d) => d.search.includes(q));
  const rankOf = (d) => (d.neutral ? 2 : d.done ? 1 : 0);
  dList.sort((a, b) => rankOf(a) - rankOf(b) || b.time - a.time);
  const dPending = dList.filter((d) => !d.neutral && !d.done).length;

  const dCards = dList.map((d) => {
    const t = d.t;
    const cls = d.neutral ? 'neutral' : d.done ? 'done' : 'pending';
    const pill = d.neutral ? `<span class="pill neutral">同学话题 · 不计入</span>` : d.done ? `<span class="pill ok">${d.doneLabel}</span>` : `<span class="pill todo">${d.pendingLabel}</span>`;
    let replyHtml = '';
    if (d.platform === 'yuketang' && (t.myComments || []).length) {
      replyHtml = t.myComments.map((m) => `<div class="my-reply"><div class="my-reply-head">我的评论${m.score != null ? `<span>得分 ${esc(m.score)}</span>` : ''}${m.timeMs ? `<span>${esc(fmtDateTime(m.timeMs))}</span>` : ''}</div>${m.text ? `<p>${esc(m.text)}</p>` : ''}</div>`).join('');
    } else if (d.platform === 'chaoxing' && t.myReply) {
      const mr = t.myReply;
      const text = mr.text ? esc(mr.text) : mr.hasAttachment ? '（以附件形式回复）' : '（已回复）';
      const atts = (mr.attachments || []).length
        ? `<div class="att-list">${mr.attachments.map((n) => `<span class="att-chip">${ICON_CLIP}${esc(n)}</span>`).join('')}</div>`
        : '';
      replyHtml = `<div class="my-reply blue"><div class="my-reply-head">我的回复${mr.hasAttachment ? '<span>含附件</span>' : ''}${mr.timeMs ? `<span>${esc(fmtDateTime(mr.timeMs))}</span>` : ''}</div><p>${text}</p>${atts}</div>`;
    }
    const snippet = t.contentSnippet ? `<p class="insight-text">${esc(t.contentSnippet)}</p>` : '';
    const meta = [];
    if (d.author) meta.push('发布人 ' + esc(d.author));
    meta.push(t.createTimeMs || t.publishTimeMs ? esc(fmtDateTime(t.createTimeMs || t.publishTimeMs)) : '时间未知');
    meta.push(`${t.replyCount ?? d.t.commentCount ?? 0} 条回复`);
    return `<article class="insight-card ${cls}">
      <div class="insight-tags">${platformTag(d.platform)}<span class="tag tag-soft">${esc(d.course.name)}</span><span class="spacer"></span>${pill}</div>
      <h4 class="insight-title">${esc(t.title || '（无标题话题）')}</h4>
      <p class="insight-meta">${meta.join(' · ')}</p>
      ${snippet}
      ${replyHtml}
    </article>`;
  }).join('');

  // ---- 公告 ----
  const anns = [];
  for (const c of ytCourses) {
    for (const a of c.announcements || []) {
      anns.push({
        platform: 'yuketang', course: c, a, hint: hasActionHint(a.text),
        search: [a.title, c.name, a.publisher, a.text, ...(a.attachments || []).map((f) => f.name)].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  let aList = anns.filter((x) => pf === 'all' || x.platform === pf);
  if (q) aList = aList.filter((x) => x.search.includes(q));
  aList.sort((a, b) => (b.a.publishTimeMs || 0) - (a.a.publishTimeMs || 0));

  const aCards = aList.map(({ course, a, hint }) => {
    const readPill = a.read === true ? '<span class="pill ok">已读</span>' : a.read === false ? '<span class="pill todo">未读</span>' : '<span class="pill neutral">已读状态未知</span>';
    const atts = a.attachments || [];
    const attHtml = atts.length
      ? `<div class="att-list">${atts.map((f) => f.url ? `<button type="button" class="att-chip link" data-act="ext" data-url="${esc(f.url)}">${ICON_CLIP}${esc(f.name)}</button>` : `<span class="att-chip">${ICON_CLIP}${esc(f.name)}</span>`).join('')}</div>`
      : '';
    const meta = [];
    if (a.publisher) meta.push('发布人 ' + esc(a.publisher));
    if (a.publishTimeMs) meta.push(esc(fmtDateTime(a.publishTimeMs)));
    if (a.readCount) meta.push(`${a.readCount} 人已读`);
    return `<article class="insight-card ann">
      <div class="insight-tags">${platformTag('yuketang')}<span class="tag tag-soft">${esc(course.name)}</span>${hint ? '<span class="tag tag-gold">含行动要求</span>' : ''}<span class="spacer"></span>${readPill}</div>
      <h4 class="insight-title">${esc(a.title || '（无标题公告）')}</h4>
      ${meta.length ? `<p class="insight-meta">${meta.join(' · ')}</p>` : ''}
      ${a.text ? `<p class="insight-text">${esc(a.text)}</p>` : ''}
      ${attHtml}
    </article>`;
  }).join('');

  const filterNote = ui.platform !== 'all' || q
    ? `当前筛选：${ui.platform !== 'all' ? PLATFORM_LABEL[ui.platform] : '全部平台'}${q ? ` · 关键词“${esc(ui.query.trim())}”` : ''} <button type="button" class="link-btn" data-act="clear-filter">清除筛选</button>`
    : '';

  return `<div class="insight-section">
      <div class="section-head"><h2>讨论区</h2><span class="rule"></span><span class="cnt">共 ${dList.length} 条 · 待完成 ${dPending} 条${ui.platform !== 'all' ? ' · ' + PLATFORM_LABEL[ui.platform] : ''}</span></div>
      <p class="view-note">完成判定：雨课堂看「我是否在该话题下评论」，学习通教师话题看「我是否已回复」；同学发起的话题不计入官方待办。置顶与普通话题已合并去重。${filterNote ? ' ' + filterNote : ''}</p>
      ${dCards ? `<div class="insight-list">${dCards}</div>` : emptyHtml('没有匹配的讨论话题', q || ui.platform !== 'all' ? '试试清除筛选或更换关键词。' : '同步数据后这里会展示两平台的讨论话题与我的评论 / 回复。')}
    </div>
    <div class="insight-section">
      <div class="section-head"><h2>公告栏</h2><span class="rule"></span><span class="cnt">共 ${aList.length} 条 · 含行动要求 ${aList.filter((x) => x.hint).length} 条</span></div>
      <p class="view-note">公告的已读状态由平台「已读用户列表」判定（不是接口里的 is_read 字段）。正文含「上传 / 提交 / 截止」等关键词的公告，会同步出现在「待办清单 → 公告提醒」。${ui.platform === 'chaoxing' ? ' 学习通课程暂未接入公告数据源。' : ''}</p>
      ${aCards ? `<div class="insight-list">${aCards}</div>` : emptyHtml('没有匹配的公告', ui.platform === 'chaoxing' ? '学习通课程暂无公告数据源，切换到「全部」或「雨课堂」可查看雨课堂公告。' : '试试清除筛选或更换关键词。')}
    </div>`;
}

// ---------------------------------------------------------------------------
// 设置视图
// ---------------------------------------------------------------------------
function renderSettings(stats) {
  const s = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  const srcYt = state.sources.yuketang || {};
  const srcCx = state.sources.chaoxing || {};
  const warnings = [...(srcYt.warnings || []), ...(srcCx.warnings || [])];
  const opts = (pairs, val) => pairs.map(([v, l]) => `<option value="${v}" ${Number(val) === Number(v) ? 'selected' : ''}>${l}</option>`).join('');
  const autoOpts = [[0, '仅手动同步'], [30, '每 30 分钟'], [60, '每 1 小时'], [120, '每 2 小时'], [240, '每 4 小时']];
  const leadOpts = [[24, '提前 1 天'], [72, '提前 3 天'], [168, '提前 7 天'], [0, '不提醒']];
  const themeOpt = (v, label, cls) => `<label class="theme-opt"><input type="radio" name="theme" value="${v}" ${s.theme === v ? 'checked' : ''}><span class="swatch ${cls}"><i></i>${label}</span></label>`;

  const syncPanel = `<div class="panel">
    <div class="panel-head"><div><h3 class="panel-title"><span class="dot emerald"></span>同步与提醒</h3><p class="panel-sub">自动同步会在后台临时打开平台页面，读完即关闭</p></div></div>
    <div class="setting-row">
      <div><b>自动同步</b><p>按固定间隔在后台读取两平台最新数据；需保持浏览器中已登录雨课堂与学习通。</p></div>
      <div class="ctl"><select id="setAutoSync" aria-label="自动同步间隔">${opts(autoOpts, s.autoSyncMinutes)}</select></div>
    </div>
    <div class="setting-row">
      <div><b>桌面通知</b><p>同步发现新增待办、任务临近截止、每日小结时发送系统通知。</p></div>
      <div class="ctl"><label class="switch"><input type="checkbox" id="setNotif" ${s.notifications ? 'checked' : ''} aria-label="桌面通知"><span></span></label></div>
    </div>
    <div class="setting-row">
      <div><b>截止提醒时间</b><p>带明确截止时间的作业 / 考核，进入该时间窗后提醒一次。</p></div>
      <div class="ctl"><select id="setLead" aria-label="提前提醒时间" ${s.notifications ? '' : 'disabled'}>${opts(leadOpts, s.deadlineLeadHours)}</select></div>
    </div>
    <div class="setting-row">
      <div><b>每日待办小结</b><p>每天到点汇总仍未完成的官方待办，仅在有待办时提醒。</p></div>
      <div class="ctl"><input type="time" id="setDigestTime" value="${esc(s.digestTime || '20:00')}" aria-label="每日小结时间" ${s.dailyDigest ? '' : 'disabled'}><label class="switch"><input type="checkbox" id="setDigest" ${s.dailyDigest ? 'checked' : ''} aria-label="每日待办小结"><span></span></label></div>
    </div>
    <p class="about-foot">雨课堂：${esc(sourceShort(srcYt))}${srcYt.message && srcYt.message !== sourceShort(srcYt) ? ' · ' + esc(srcYt.message) : ''}<br>学习通：${esc(sourceShort(srcCx))}${srcCx.message && srcCx.message !== sourceShort(srcCx) ? ' · ' + esc(srcCx.message) : ''}${state.attemptedAt ? `<br>最近一次尝试同步：${esc(fmtFull(state.attemptedAt))}` : ''}</p>
  </div>`;

  const themePanel = `<div class="panel">
    <div class="panel-head"><div><h3 class="panel-title"><span class="dot gold"></span>外观</h3><p class="panel-sub">奶油纸感浅色与墨绿深色，可跟随系统自动切换</p></div></div>
    <div class="theme-opts">
      ${themeOpt('light', '浅色', 'light')}
      ${themeOpt('dark', '深色', 'dark')}
      ${themeOpt('system', '跟随系统', 'system')}
    </div>
    <p class="about-foot">右上角的太阳 / 月亮按钮也可以在浅色与深色之间快速切换。</p>
  </div>`;

  const dataPanel = `<div class="panel span-2">
    <div class="panel-head"><div><h3 class="panel-title"><span class="dot"></span>数据管理</h3><p class="panel-sub">数据只保存在本机浏览器，可随时导出或恢复初始快照</p></div></div>
    <div class="data-actions">
      <button type="button" class="btn btn-primary" data-act="sync-all">立即同步两平台</button>
      <button type="button" class="btn btn-ghost" data-act="export-json">导出全部数据（JSON）</button>
      <button type="button" class="btn btn-ghost" data-act="export-csv">导出待办清单（CSV）</button>
      <button type="button" class="btn btn-danger-soft" data-act="reset-seed">恢复初始快照</button>
    </div>
    <div class="data-stats">
      <div><b>${stats.officialTotal}</b><span>官方任务</span></div>
      <div><b>${stats.officialPending}</b><span>官方待处理</span></div>
      <div><b>${stats.courses.yuketang + stats.courses.chaoxing}</b><span>已收录课程</span></div>
      <div><b>${stats.classroomTodos.length}</b><span>课堂待签到</span></div>
    </div>
    <p class="about-foot">${hasChrome ? '当前运行在浏览器扩展环境：数据保存在 chrome.storage.local，由后台 Service Worker 负责同步。' : '当前为本地预览（演示）模式：展示虚构演示数据快照，数据只写入浏览器 localStorage；把 extension 文件夹加载为扩展后才会执行真实同步。'}</p>
    ${warnings.length ? `<p class="about-foot"><b>最近一次同步提示（${warnings.length} 项）</b><br>${warnings.slice(0, 10).map((w) => esc(w)).join('<br>')}${warnings.length > 10 ? `<br>…以及另外 ${warnings.length - 10} 项` : ''}</p>` : ''}
  </div>`;

  const aboutPanel = `<div class="panel span-2">
    <div class="panel-head"><div><h3 class="panel-title"><span class="dot emerald"></span>关于与权限说明</h3><p class="panel-sub">课业罗盘 v1.1.0 · 非官方自用工具</p></div></div>
    <ul class="about-list">
      <li><b>读取方式</b>：同步时临时打开一个后台标签页访问已登录的雨课堂 / 学习通页面，在页面上下文内调用平台自身接口并解析 DOM，采集完成后立即关闭该标签页；不会读取其它标签页。</li>
      <li><b>host 权限（*.yuketang.cn / *.chaoxing.com）</b>：仅用于上述已登录页面内的数据读取，复用浏览器现有 Cookie 登录态，不接触账号密码。</li>
      <li><b>scripting 权限</b>：用于把只读采集脚本注入到上面这些平台页面中执行。</li>
      <li><b>storage 权限</b>：课程、待办快照、同步状态与偏好设置仅保存在本机 chrome.storage.local，不上传任何第三方服务器。</li>
      <li><b>alarms / notifications 权限</b>：用于定时自动同步、截止提醒与每日小结通知。</li>
      <li><b>完成判定</b>：雨课堂作业 / 考核按完成状态（未开始 / 待批阅 / 已提交 / 已完成）判定；讨论按我是否评论判定；公告按已读用户列表判定。学习通作业按列表状态判定，教师话题讨论按 getMyReplyList 判定；同学话题不计入官方待办。</li>
      <li><b>已知限制</b>：雨课堂默认截止时间 2027-01-31 23:59:59 并非真实截止，展示时会隐藏并注明；已过截止但未完成的任务仍会保留；学习通仅同步「我学的课」；若平台改版导致接口或选择器变化，课程卡片与同步提示会显示失败原因。</li>
      <li><b>使用提醒</b>：本工具仅供个人学习规划参考，请遵守学校与平台的使用规定，不要高频同步。</li>
    </ul>
  </div>`;

  return `<div class="settings-grid">${syncPanel}${themePanel}${dataPanel}${aboutPanel}</div>`;
}

// ---------------------------------------------------------------------------
// 课程详情抽屉
// ---------------------------------------------------------------------------
function findCourse(courseId) {
  for (const p of ['chaoxing', 'yuketang']) {
    const c = ((state.platforms[p] && state.platforms[p].courses) || []).find((x) => courseIdOf(x) === String(courseId));
    if (c) return { course: c, platform: p };
  }
  return null;
}

function openDrawer(courseId) {
  const found = findCourse(courseId);
  if (!found) return;
  drawer = { courseId, tab: 'chapters' };
  const d = $('#drawer');
  const bd = $('#drawerBackdrop');
  if (d) d.hidden = false;
  if (bd) bd.hidden = false;
  document.body.style.overflow = 'hidden';
  renderDrawer();
}

function closeDrawer() {
  if (!drawer) return;
  drawer = null;
  const d = $('#drawer');
  const bd = $('#drawerBackdrop');
  if (d) d.hidden = true;
  if (bd) bd.hidden = true;
  document.body.style.overflow = '';
}

function leafRowHtml(l) {
  const pillCls = l.completed ? (l.status === 'submitted_pending' ? 'warn' : 'ok') : (l.type === 8 || l.type === 5 || l.type === 6 || l.type === 9 ? 'todo' : 'neutral');
  const pillLabel = l.statusLabel || (l.completed ? '已完成' : '未完成');
  const overdue = !l.completed && l.isScore && l.deadlineMs && !l.deadlineIsDefault && l.deadlineMs < Date.now();
  const due = l.isScore && l.deadlineMs && !l.deadlineIsDefault ? `<span class="leaf-due ${overdue ? 'over' : ''}">${esc(fmtDateTime(l.deadlineMs))} 截止</span>` : '';
  const score = l.scoreText != null ? `<span class="leaf-score${l.scoreText === '--' ? ' muted' : ''}">${esc(l.scoreText)}</span>` : '';
  return `<div class="leaf ${l.completed ? 'done' : ''}">
    <span class="leaf-type t${l.type}">${TYPE_CHAR[l.type] || '·'}</span>
    <span class="leaf-name">${esc(l.name)}</span>
    <span class="leaf-side">${due}${score}<span class="pill ${pillCls}">${esc(pillLabel)}</span></span>
  </div>`;
}

function drawerYtChapters(c) {
  if (c.error && !(c.chapters || []).length) return `<div class="drawer-empty">章节数据读取失败：${esc(c.error)}</div>`;
  if (!(c.chapters || []).length) return `<div class="drawer-empty">这门课暂无章节内容（可能尚未开课或未发布学习内容）。</div>`;
  return (c.chapters || []).map((ch) => `<div class="chapter-block">
    <div class="chapter-title"><span class="ch-dot"></span>${esc(ch.name || '未分类')}<span class="muted" style="font-weight:500;font-size:12px">${(ch.leaves || []).length} 项</span></div>
    <div class="leaf-list">${(ch.leaves || []).map(leafRowHtml).join('') || '<div class="drawer-empty">本章暂无内容</div>'}</div>
  </div>`).join('');
}

function drawerYtAssignments(c) {
  const list = c.assignments || [];
  if (!list.length) return `<div class="drawer-empty">这门课暂无作业 / 考核数据。</div>`;
  return `<div class="drawer-list">${list.map((a) => {
    const overdue = !a.completed && a.deadlineMs && !a.deadlineIsDefault && a.deadlineMs < Date.now();
    const dl = a.deadlineIsDefault ? '未单独设置截止时间（页面默认值 2027-01-31 23:59 仅为课程结束时间）' : a.deadlineMs ? `截止 ${fmtFull(a.deadlineMs)}` : '无截止时间';
    const cd = a.deadlineMs && !a.deadlineIsDefault ? countdownInfo(a.deadlineMs) : null;
    return `<div class="drawer-item ${overdue ? 'overdue' : ''}">
      <div class="drawer-item-top"><h4>${esc(a.name)}</h4><span class="pill ${a.completed ? (a.status === 'submitted_pending' ? 'warn' : 'ok') : 'todo'}">${esc(a.statusLabel || (a.completed ? '已完成' : '未完成'))}</span></div>
      <p class="meta">${esc(a.typeLabel || '考核')}${a.scoreText != null ? ` · 得分 ${esc(a.scoreText)}` : ''}${cd ? ` · <span class="countdown tone-${cd.tone}" data-deadline="${a.deadlineMs}">${cd.text}</span>` : ''}</p>
      <p class="sub">${esc(dl)}</p>
    </div>`;
  }).join('')}</div>`;
}

function drawerYtDiscussions(c) {
  if (c.discussionsError) return `<div class="drawer-empty">讨论区读取失败：${esc(c.discussionsError)}</div>`;
  const list = c.discussions || [];
  if (!list.length) return `<div class="drawer-empty">这门课暂无讨论话题。</div>`;
  return `<div class="drawer-list">${list.map((t) => {
    const my = (t.myComments || []).map((m) => `<div class="my-reply"><div class="my-reply-head">我的评论${m.score != null ? `<span>得分 ${esc(m.score)}</span>` : ''}${m.timeMs ? `<span>${esc(fmtDateTime(m.timeMs))}</span>` : ''}</div>${m.text ? `<p>${esc(m.text)}</p>` : ''}</div>`).join('');
    const countNote = t.commentsReported != null && t.commentsReported !== t.commentCount ? `（接口显示 ${t.commentsReported} 条）` : '';
    return `<div class="drawer-item">
      <div class="drawer-item-top"><h4>${esc(t.title)}</h4><span class="pill ${t.iCommented ? 'ok' : 'todo'}">${t.iCommented ? '我评论了' : '我未评论'}</span></div>
      <p class="meta">${esc(fmtDateTime(t.publishTimeMs)) || '时间未知'} · 已读取 ${t.commentCount ?? 0} 条评论${esc(countNote)}</p>
      ${t.contentSnippet ? `<p class="sub">${esc(t.contentSnippet)}</p>` : ''}
      ${my}
    </div>`;
  }).join('')}</div>`;
}

function drawerYtAnnouncements(c) {
  if (c.announcementsError) return `<div class="drawer-empty">公告读取失败：${esc(c.announcementsError)}</div>`;
  const list = c.announcements || [];
  if (!list.length) return `<div class="drawer-empty">这门课暂无公告。</div>`;
  return `<div class="drawer-list">${list.map((a) => {
    const readPill = a.read === true ? '<span class="pill ok">已读</span>' : a.read === false ? '<span class="pill todo">未读</span>' : '<span class="pill neutral">已读状态未知</span>';
    const atts = a.attachments || [];
    return `<div class="drawer-item">
      <div class="drawer-item-top"><h4>${esc(a.title)}</h4>${readPill}</div>
      <p class="meta">${a.publisher ? '发布人 ' + esc(a.publisher) + ' · ' : ''}${esc(fmtDateTime(a.publishTimeMs)) || '时间未知'}${a.readCount ? ` · ${a.readCount} 人已读` : ''}</p>
      ${a.text ? `<p class="sub" style="white-space:pre-wrap">${esc(a.text)}</p>` : ''}
      ${atts.length ? `<div class="att-list">${atts.map((f) => f.url ? `<button type="button" class="att-chip link" data-act="ext" data-url="${esc(f.url)}">${ICON_CLIP}${esc(f.name)}</button>` : `<span class="att-chip">${ICON_CLIP}${esc(f.name)}</span>`).join('')}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function drawerCxChapters(c) {
  if (c.chaptersError) return `<div class="drawer-empty">章节读取失败：${esc(c.chaptersError)}</div>`;
  const units = c.chapters || [];
  if (!units.length) return `<div class="drawer-empty">这门课暂无章节数据。</div>`;
  return units.map((u) => `<div class="chapter-block">
    <div class="chapter-title"><span class="ch-dot"></span>${esc(u.name)}<span class="muted" style="font-weight:500;font-size:12px">${(u.sections || []).length} 节</span></div>
    <div class="leaf-list">${(u.sections || []).map((s) => `<div class="leaf ${s.completed ? 'done' : ''}">
      <span class="leaf-type t0">${s.completed ? '✓' : '节'}</span>
      <span class="leaf-name">${esc(s.title || '未命名小节')}</span>
      <span class="leaf-side"><span class="pill ${s.completed ? 'ok' : 'todo'}">${esc(s.statusLabel || (s.completed ? '已完成' : '未完成'))}</span></span>
    </div>`).join('')}</div>
  </div>`).join('');
}

function drawerCxWorks(c) {
  if (c.worksError) return `<div class="drawer-empty">作业读取失败：${esc(c.worksError)}</div>`;
  const list = c.works || [];
  if (!list.length) return `<div class="drawer-empty">这门课暂无作业。</div>`;
  return `<div class="drawer-list">${list.map((w) => {
    const pillCls = w.statusKey === 'completed' ? 'ok' : w.statusKey === 'pending_review' ? 'warn' : 'todo';
    const overdue = !w.submitted && w.deadlineMs && w.deadlineMs < Date.now();
    const meta = [];
    if (w.answerWindow) meta.push(`作答时间 ${w.answerWindow}`);
    if (w.submittedAtText) meta.push(`提交于 ${w.submittedAtText}`);
    if (w.questionCount != null) meta.push(`题量 ${w.questionCount}`);
    if (w.fullScore != null) meta.push(`满分 ${w.fullScore}`);
    return `<div class="drawer-item ${overdue ? 'overdue' : ''}">
      <div class="drawer-item-top"><h4>${esc(w.title || '未命名作业')}</h4><span class="pill ${pillCls}">${esc(w.statusLabel || '')}</span></div>
      ${meta.length ? `<p class="meta">${esc(meta.join(' · '))}</p>` : ''}
      ${w.url ? `<div class="att-list"><button type="button" class="att-chip link" data-act="ext" data-url="${esc(w.url)}">打开作业详情 ↗</button></div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function drawerCxDiscussions(c) {
  if (c.discussionsError) return `<div class="drawer-empty">讨论区读取失败：${esc(c.discussionsError)}</div>`;
  const list = c.discussions || [];
  if (!list.length) return `<div class="drawer-empty">这门课暂无讨论话题。</div>`;
  return `<div class="drawer-list">${list.map((t) => {
    const neutral = !t.isTeacherTopic;
    const pill = neutral ? '<span class="pill neutral">同学话题 · 不计入</span>' : t.iReplied ? '<span class="pill ok">我回复了</span>' : '<span class="pill todo">我未回复</span>';
    let reply = '';
    if (t.myReply) {
      const mr = t.myReply;
      const text = mr.text ? esc(mr.text) : mr.hasAttachment ? '（以附件形式回复）' : '（已回复）';
      const atts = (mr.attachments || []).length ? `<div class="att-list">${mr.attachments.map((n) => `<span class="att-chip">${ICON_CLIP}${esc(n)}</span>`).join('')}</div>` : '';
      reply = `<div class="my-reply blue"><div class="my-reply-head">我的回复${mr.hasAttachment ? '<span>含附件</span>' : ''}${mr.timeMs ? `<span>${esc(fmtDateTime(mr.timeMs))}</span>` : ''}</div><p>${text}</p>${atts}</div>`;
    }
    return `<div class="drawer-item">
      <div class="drawer-item-top"><h4>${esc(t.title)}</h4>${pill}</div>
      <p class="meta">${esc(t.author || '未知作者')} · ${esc(fmtDateTime(t.createTimeMs)) || '时间未知'} · ${t.replyCount ?? 0} 条回复</p>
      ${t.contentSnippet ? `<p class="sub">${esc(t.contentSnippet)}</p>` : ''}
      ${reply}
    </div>`;
  }).join('')}</div>`;
}

function drawerCxExams(c) {
  const exams = c.exams || [];
  const tasks = c.tasks || [];
  const examHtml = c.examError
    ? `<div class="drawer-empty">考试读取失败：${esc(c.examError)}</div>`
    : exams.length
      ? `<div class="drawer-list">${exams.map((x) => `<div class="drawer-item"><h4>${esc(x.title)}</h4>${x.rawText ? `<p class="meta">${esc(x.rawText)}</p>` : ''}</div>`).join('')}</div>`
      : `<div class="drawer-empty">${esc(c.examText || '暂无考试')}</div>`;
  const taskHtml = c.tasksError
    ? `<div class="drawer-empty">任务读取失败：${esc(c.tasksError)}</div>`
    : tasks.length
      ? `<div class="drawer-list">${tasks.map((x) => `<div class="drawer-item"><h4>${esc(x.title || '课堂任务')}</h4></div>`).join('')}</div>`
      : `<div class="drawer-empty">${esc(c.taskText || '暂无任务')}</div>`;
  return `<div class="drawer-sec-title">考试</div>${examHtml}<div class="drawer-sec-title">课堂任务</div>${taskHtml}`;
}

function renderDrawer() {
  if (!drawer) return;
  const host = $('#drawer');
  if (!host) return;
  const found = findCourse(drawer.courseId);
  if (!found) { closeDrawer(); return; }
  const { course: c, platform: p } = found;
  const pct = courseProgress(c);
  const sm = courseSummary(c);
  const tabs = p === 'yuketang'
    ? [
        { id: 'chapters', label: '章节内容', n: (c.chapters || []).reduce((n, ch) => n + (ch.leaves || []).length, 0) },
        { id: 'assignments', label: '考核作业', n: (c.assignments || []).length },
        { id: 'discussions', label: '讨论区', n: (c.discussions || []).length },
        { id: 'announcements', label: '公告', n: (c.announcements || []).length },
      ]
    : [
        { id: 'chapters', label: '章节进度', n: sm.chaptersTotal },
        { id: 'works', label: '作业', n: sm.worksTotal },
        { id: 'discussions', label: '讨论区', n: sm.discussionsTotal },
        { id: 'exams', label: '考试与任务', n: sm.examsTotal + sm.tasksTotal },
      ];
  if (!tabs.some((t) => t.id === drawer.tab)) drawer.tab = 'chapters';
  let bodyHtml = '';
  if (p === 'yuketang') {
    bodyHtml = drawer.tab === 'chapters' ? drawerYtChapters(c) : drawer.tab === 'assignments' ? drawerYtAssignments(c) : drawer.tab === 'discussions' ? drawerYtDiscussions(c) : drawerYtAnnouncements(c);
  } else {
    bodyHtml = drawer.tab === 'chapters' ? drawerCxChapters(c) : drawer.tab === 'works' ? drawerCxWorks(c) : drawer.tab === 'discussions' ? drawerCxDiscussions(c) : drawerCxExams(c);
  }
  const chips = [];
  if (p === 'yuketang') {
    if (c.unitTotal) chips.push(`任务点 ${c.unitDone}/${c.unitTotal}`);
    chips.push(`学习进度 ${c.progress ?? 0}%`);
    if (c.score != null) chips.push(`得分 ${c.score}`);
    chips.push(`${sm.assignmentsTotal} 项考核 · ${sm.discussionsTotal} 个话题`);
  } else {
    chips.push(`任务点 ${c.pointsDone ?? '—'}/${c.pointsTotal ?? '—'}`);
    chips.push(`章节 ${sm.chaptersDone}/${sm.chaptersTotal}`);
    chips.push(`作业 ${sm.worksDone}/${sm.worksTotal}`);
    chips.push(`考试 ${sm.examsTotal} · 任务 ${sm.tasksTotal}`);
  }
  const src = state.sources[p] || {};
  host.innerHTML = `<div class="drawer-head">
      <div class="drawer-tags">${platformTag(p)}<span class="tag tag-soft">${p === 'yuketang' ? '雨课堂课程' : '学习通课程'}</span>${c.className ? `<span class="tag tag-soft">${esc(c.className)}</span>` : ''}</div>
      <button type="button" class="drawer-close" data-drawer-close aria-label="关闭详情">✕</button>
      <h2>${esc(c.name)}</h2>
      <p class="drawer-sub">${esc(c.teacher || '教师未标注')}${c.className ? ' · ' + esc(c.className) : ''}</p>
      <div class="drawer-summary">
        <div class="drawer-ring">${ringSvg(pct, 74, 7, 'ringDrawer')}<b>${pct}%</b></div>
        <div class="drawer-summary-text">${chips.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</div>
      </div>
    </div>
    <div class="drawer-tabs">${tabs.map((t) => `<button type="button" class="${t.id === drawer.tab ? 'active' : ''}" data-drawer-tab="${t.id}">${t.label}<span class="n">${t.n}</span></button>`).join('')}</div>
    <div class="drawer-body">${bodyHtml}</div>
    <div class="drawer-foot"><span>数据：${esc(sourceShort(src))}${c.courseId ? ` · 课程号 ${esc(c.courseId)}` : ''}</span><button type="button" class="btn btn-primary btn-sm" data-act="ext" data-url="${esc(c.url || '')}">在浏览器中打开课程 ↗</button></div>`;
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------
function dateStamp() {
  const p = partsOf(Date.now(), { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}${p.month}${p.day}`;
}
function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}
function exportCsv() {
  const stats = computeStats(state);
  const rows = [['分类', '平台', '类型', '课程', '教师', '标题', '状态', '截止时间', '详情', '链接']];
  const push = (group, t) => rows.push([
    group, PLATFORM_LABEL[t.platform] || t.platform, t.typeLabel || '', t.courseName || '', t.courseTeacher || '',
    t.title || '', t.statusLabel || '', t.deadlineMs ? fmtFull(t.deadlineMs) : '', truncate(t.detail || '', 300), t.url || '',
  ]);
  stats.officialTodos.forEach((t) => push('官方待办', t));
  stats.classroomTodos.forEach((t) => push('课堂活动', t));
  stats.announcementTodos.forEach((t) => push('公告提醒', t));
  stats.ignoredTodos.forEach((t) => push('已忽略', t));
  const csv = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  download(`课业罗盘-待办清单-${dateStamp()}.csv`, csv, 'text/csv;charset=utf-8');
  toast(`已导出 ${rows.length - 1} 条待办到 CSV`, 'ok');
}
function exportJson() {
  const data = { app: '课业罗盘', version: '1.0.0', exportedAt: new Date().toISOString(), state };
  download(`课业罗盘-数据-${dateStamp()}.json`, JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
  toast('已导出全部数据（JSON）', 'ok');
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------
function onRootClick(e) {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'ext') { e.preventDefault(); openExternal(el.dataset.url); return; }
  if (act === 'todo-tab') { ui.todoTab = el.dataset.tab; renderView(); return; }
  if (act === 'course-filter') { ui.courseFilter = el.dataset.filter; renderView(); return; }
  if (act === 'clear-filter') {
    ui.query = ''; ui.platform = 'all'; ui.courseFilter = 'all';
    const inp = $('#searchInput'); if (inp) inp.value = '';
    render();
    return;
  }
  if (act === 'open-course') { openDrawer(el.dataset.courseId); return; }
  if (act === 'goto-todo') {
    ui.todoTab = 'official'; ui.platform = el.dataset.platform || 'all'; ui.query = '';
    const inp = $('#searchInput'); if (inp) inp.value = '';
    if (location.hash !== '#todos') location.hash = '#todos';
    else render();
    return;
  }
  if (act === 'sync-platform') { triggerSync(el.dataset.platform); return; }
  if (act === 'ignore-todo') { mutateIgnored(el.dataset.key, false); return; }
  if (act === 'restore-todo') { mutateIgnored(el.dataset.key, true); return; }
  if (act === 'login-start') { startLoginFlow(el.dataset.platform); return; }
  if (act === 'login-refresh') { refreshLoginFlow(el.dataset.platform); return; }
  if (act === 'login-close') { closeLoginFlow(el.dataset.platform); return; }
  if (act === 'sync-all') { triggerSync(); return; }
  if (act === 'export-json') { exportJson(); return; }
  if (act === 'export-csv') { exportCsv(); return; }
  if (act === 'reset-seed') { resetSeed(); return; }
}

function onRootChange(e) {
  const t = e.target;
  if (!t) return;
  if (t.id === 'setAutoSync') updateSettings({ autoSyncMinutes: Number(t.value) });
  else if (t.id === 'setNotif') updateSettings({ notifications: t.checked });
  else if (t.id === 'setLead') updateSettings({ deadlineLeadHours: Number(t.value) });
  else if (t.id === 'setDigest') updateSettings({ dailyDigest: t.checked });
  else if (t.id === 'setDigestTime') updateSettings({ digestTime: t.value || '20:00' });
  else if (t.name === 'theme') updateSettings({ theme: t.value });
}

let eventsBound = false;
function bindEvents() {
  if (eventsBound) return;
  eventsBound = true;
  const sideBtn = $('#sideSyncBtn');
  if (sideBtn) sideBtn.addEventListener('click', () => triggerSync());
  const topBtn = $('#topSyncBtn');
  if (topBtn) topBtn.addEventListener('click', () => triggerSync());
  const themeBtn = $('#themeBtn');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
  const search = $('#searchInput');
  if (search) search.addEventListener('input', () => {
    ui.query = search.value;
    if (['todos', 'courses', 'insights'].includes(ui.view)) renderView();
  });
  const pf = $('#platformFilter');
  if (pf) pf.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-platform]');
    if (!b) return;
    ui.platform = b.dataset.platform;
    $$('button', pf).forEach((x) => x.classList.toggle('active', x === b));
    renderView();
  });

  const root = $('#viewRoot');
  if (root) {
    root.addEventListener('click', onRootClick);
    root.addEventListener('change', onRootChange);
    root.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.closest) {
        const card = e.target.closest('[data-act="open-course"]');
        if (card) { e.preventDefault(); openDrawer(card.dataset.courseId); }
      }
    });
  }

  const drawerEl = $('#drawer');
  if (drawerEl) drawerEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-drawer-close]')) { closeDrawer(); return; }
    const tabBtn = e.target.closest('[data-drawer-tab]');
    if (tabBtn && drawer) { drawer.tab = tabBtn.dataset.drawerTab; renderDrawer(); return; }
    const ext = e.target.closest('[data-act="ext"]');
    if (ext) openExternal(ext.dataset.url);
  });
  const bd = $('#drawerBackdrop');
  if (bd) bd.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', () => {
      if (((state && state.settings && state.settings.theme) || 'system') === 'system') applyTheme();
    });
  }

  window.addEventListener('hashchange', () => {
    const v = currentViewFromHash();
    if (v !== ui.view) {
      ui.view = v;
      ui.query = '';
      const inp = $('#searchInput'); if (inp) inp.value = '';
      closeDrawer();
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function init() {
  if (hasChrome) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      if (r && r.ok && r.state) state = r.state;
      if (r && r.version) backendVersion = r.version;
    } catch (e) { /* ignore */ }
    if (!state) {
      try {
        const got = await chrome.storage.local.get(STORAGE_KEY);
        state = got[STORAGE_KEY] || null;
      } catch (e) { /* ignore */ }
    }
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STORAGE_KEY] && changes[STORAGE_KEY].newValue) {
          state = changes[STORAGE_KEY].newValue;
          afterStateChange();
        }
      });
    } catch (e) { /* ignore */ }
  } else {
    try {
      const raw = localStorage.getItem(DEMO_KEY);
      if (raw) state = JSON.parse(raw);
    } catch (e) { /* ignore */ }
  }
  if (!state) state = makeDemoState();
  state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  if (!state.syncStatus) state.syncStatus = { running: false, current: null, message: '', startedAt: null, finishedAt: null, results: null };
  if (!state.meta) state.meta = { notifiedDeadlines: {}, lastDigestDate: '' };
  wasRunning = !!state.syncStatus.running;
  ui.view = currentViewFromHash();
  applyTheme();
  bindEvents();
  render();
  maybeAutoLogin();
  setInterval(refreshCountdowns, 30000);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();


