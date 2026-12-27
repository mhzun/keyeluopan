// 课业罗盘 · 后台 Service Worker（Manifest V3, module）
// 职责：状态初始化与持久化、两平台同步编排、徽标/通知/定时任务
import { SEED_STATE } from './data/seed.js';
import { buildTodos, computeStats } from './lib/model.js';
import { collectYuketang } from './adapters/yuketang.js';
import { collectChaoxing } from './adapters/chaoxing.js';
import { startLogin, loginStatus, refreshLoginQr, stopLogin, markStarting, cleanupLoginWindows } from './lib/login.js';

const STATE_KEY = 'homeworkCompassState';
const EXT_VERSION = '1.1.0';

const DEFAULT_SETTINGS = {
  autoSyncMinutes: 60,
  notifications: true,
  deadlineLeadHours: 72,
  dailyDigest: true,
  digestTime: '20:00',
  theme: 'system',
};

const clone = (v) => JSON.parse(JSON.stringify(v));

function seedState() {
  return {
    schemaVersion: 1,
    seededAt: SEED_STATE.seededAt,
    syncedAt: SEED_STATE.syncedAt,
    attemptedAt: SEED_STATE.attemptedAt,
    sources: clone(SEED_STATE.sources),
    user: clone(SEED_STATE.user),
    knownPending: clone(SEED_STATE.knownPending || []),
    platforms: clone(SEED_STATE.platforms),
    ignored: [],
    settings: { ...DEFAULT_SETTINGS },
    syncStatus: { running: false, current: null, message: '', startedAt: null, finishedAt: null, results: null },
    meta: { notifiedDeadlines: {}, lastDigestDate: '' },
  };
}

async function getState() {
  const got = await chrome.storage.local.get(STATE_KEY);
  const st = got[STATE_KEY];
  if (st && st.platforms && st.platforms.yuketang && st.platforms.chaoxing) {
    if (!st.settings) st.settings = { ...DEFAULT_SETTINGS };
    if (!st.meta) st.meta = { notifiedDeadlines: {}, lastDigestDate: '' };
    if (!Array.isArray(st.ignored)) st.ignored = [];
    return st;
  }
  const fresh = seedState();
  await chrome.storage.local.set({ [STATE_KEY]: fresh });
  return fresh;
}

async function saveState(state) {
  await chrome.storage.local.set({ [STATE_KEY]: state });
}

// ---------------------------------------------------------------------------
// 徽标
// ---------------------------------------------------------------------------
async function setBadge(state) {
  try {
    const stats = computeStats(state);
    const n = stats.officialPending;
    await chrome.action.setBadgeBackgroundColor({ color: n > 0 ? '#E2684A' : '#2E7D64' });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#FFFDF7' });
    }
    await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    await chrome.action.setTitle({
      title: n > 0 ? `课业罗盘 · ${n} 项官方待办` : '课业罗盘 · 官方任务全部完成',
    });
  } catch (e) {
    /* 徽标失败不影响主流程 */
  }
}

// ---------------------------------------------------------------------------
// 通知
// ---------------------------------------------------------------------------
const NOTIF_ICON = 'icons/icon128.png';

async function notify(id, title, message, priority = 1) {
  try {
    const iconUrl = chrome.runtime.getURL(NOTIF_ICON);
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl,
      title,
      message: String(message || '').slice(0, 600),
      priority,
    });
    return true;
  } catch (e) {
    return false;
  }
}

function safeId(s) {
  return String(s).replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 180);
}

async function notifyNewTodos(newTodos) {
  const top = newTodos.slice(0, 3);
  let allOk = true;
  for (const t of top) {
    const dl = t.deadlineMs ? `截止 ${formatShort(t.deadlineMs)}` : '无明确截止时间';
    const ok = await notify(safeId(`new:${t.key}:${Date.now()}`), `新增待办 · ${t.courseName}`, `${t.title}\n${t.typeLabel}${t.statusLabel ? ' · ' + t.statusLabel : ''} · ${dl}`);
    if (!ok) allOk = false;
  }
  if (newTodos.length > top.length) {
    const ok = await notify(safeId(`new:more:${Date.now()}`), '课业罗盘', `另有 ${newTodos.length - top.length} 项新增待办，请打开看板查看。`);
    if (!ok) allOk = false;
  }
  return allOk;
}

// ---------------------------------------------------------------------------
// 时间格式化（Asia/Shanghai）
// ---------------------------------------------------------------------------
function formatShort(ms) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms));
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch (e) {
    return '';
  }
}

function shanghaiNow(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now));
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

// ---------------------------------------------------------------------------
// 规范化：实时数据 → 看板统一模型
// ---------------------------------------------------------------------------
function normalizeYuketang(data, prev) {
  const account = {
    userId: null,
    commentUserId: null,
    universityId: null,
    name: '',
    schoolNumber: '',
    ...((prev && prev.account) || {}),
    ...(data.account || {}),
  };
  const courses = (data.courses || []).map((c) => {
    const cid = String(c.courseId ?? c.classroomId ?? '');
    const url = c.url || `https://www.yuketang.cn/v2/web/studentLog/${cid}?tab=content`;
    const discussUrl = c.discussUrl || `https://www.yuketang.cn/v2/web/studentLog/${cid}?tab=discuss`;
    const leavesByType = (arr) => (arr || []).map((l) => ({ ...l }));
    return {
      id: c.id || `yt-${cid}`,
      platform: 'yuketang',
      courseId: cid,
      classroomId: c.classroomId ?? c.courseId,
      name: c.name || '未命名课程',
      teacher: c.teacher || '',
      className: c.className || '',
      courseSign: c.courseSign || '',
      sku: c.sku ?? null,
      url,
      discussUrl,
      progress: Number(c.progress) || 0,
      score: Number(c.score) || 0,
      unitDone: Number(c.unitDone) || 0,
      unitTotal: Number(c.unitTotal) || 0,
      chapters: (c.chapters || []).map((ch) => ({
        name: ch.name || '未分类',
        leaves: leavesByType(ch.leaves),
      })),
      assignments: (c.assignments || []).map((a) => ({ ...a })),
      discussions: (c.discussions || []).map((t) => ({
        id: t.id,
        title: t.title || '未命名话题',
        publishTimeMs: t.publishTimeMs || null,
        topicType: t.topicType ?? null,
        commentCount: t.commentCount ?? 0,
        commentsReported: t.commentsReported ?? null,
        iCommented: !!t.iCommented,
        myComments: (t.myComments || []).map((m) => ({ ...m })),
        contentSnippet: t.contentSnippet || '',
        url: t.url || discussUrl,
      })),
      announcements: (c.announcements || []).map((a) => ({
        id: a.id,
        title: a.title || '未命名公告',
        publishTimeMs: a.publishTimeMs || null,
        publisher: a.publisher || '',
        read: a.read ?? null,
        readCount: a.readCount ?? 0,
        text: a.text || '',
        attachments: (a.attachments || []).map((f) => ({ name: f.name || '', url: f.url || '', size: f.size || '', type: f.type || '' })),
        url: a.url || discussUrl,
      })),
      ...(c.error ? { error: c.error } : {}),
      ...(c.discussionsError ? { discussionsError: c.discussionsError } : {}),
      ...(c.announcementsError ? { announcementsError: c.announcementsError } : {}),
      ...(c.studyError ? { studyError: c.studyError } : {}),
    };
  });
  return { platform: 'yuketang', account, courses };
}

function normalizeChaoxing(data, prev) {
  const prevAcc = (prev && prev.account) || {};
  const acc = data.account || {};
  const account = {
    uid: acc.uid ?? prevAcc.uid ?? null,
    fid: acc.fid ?? prevAcc.fid ?? '',
    name: acc.name || prevAcc.name || '',
    schoolName: acc.schoolName || prevAcc.schoolName || '',
  };
  const courses = (data.courses || []).map((c) => {
    const url = c.url || '';
    return {
      id: c.id || `cx-${c.courseId}`,
      platform: 'chaoxing',
      courseId: c.courseId,
      clazzid: c.clazzid,
      cpi: c.cpi,
      bbsid: c.bbsid || '',
      name: c.name || '未命名课程',
      teacher: c.teacher || '',
      className: c.className || '',
      fid: c.fid || account.fid || '',
      url,
      taskPoints: c.taskPoints || '',
      taskProgress: c.taskProgress ?? null,
      pointsDone: c.pointsDone ?? null,
      pointsTotal: c.pointsTotal ?? null,
      chapters: (c.chapters || []).map((ch) => ({
        name: ch.name || '未命名章节',
        sections: (ch.sections || []).map((s) => ({ ...s })),
      })),
      works: (c.works || []).map((w) => ({ ...w, url: w.url || url })),
      discussions: (c.discussions || []).map((t) => ({
        ...t,
        myReply: t.myReply ? { ...t.myReply } : null,
        url: t.url || url,
      })),
      exams: (c.exams || []).map((x) => ({ ...x })),
      examStatus: c.examStatus || 'unknown',
      examText: c.examText || '',
      tasks: (c.tasks || []).map((x) => ({ ...x })),
      taskStatus: c.taskStatus || 'unknown',
      taskText: c.taskText || '',
      ...(c.error ? { error: c.error } : {}),
      ...(c.chaptersError ? { chaptersError: c.chaptersError } : {}),
      ...(c.discussionsError ? { discussionsError: c.discussionsError } : {}),
      ...(c.worksError ? { worksError: c.worksError } : {}),
      ...(c.examError ? { examError: c.examError } : {}),
      ...(c.tasksError ? { tasksError: c.tasksError } : {}),
    };
  });
  return { platform: 'chaoxing', account, courses };
}

// ---------------------------------------------------------------------------
// 同步
// ---------------------------------------------------------------------------
let syncPromise = null;

function runSync(platforms) {
  if (syncPromise) return syncPromise;
  syncPromise = (async () => {
    try {
      return await doSync(platforms);
    } finally {
      syncPromise = null;
    }
  })();
  return syncPromise;
}

async function doSync(requested) {
  const valid = ['yuketang', 'chaoxing'];
  const platforms = Array.isArray(requested) && requested.length ? requested.filter((p) => valid.includes(p)) : valid;
  if (!platforms.length) return { ok: false, results: {}, message: '没有可同步的平台' };

  let state = await getState();
  const startedAt = Date.now();
  state.syncStatus = { running: true, current: platforms[0], message: '准备同步…', startedAt, finishedAt: null, results: null, platforms };
  await saveState(state);

  const results = {};
  for (const p of platforms) {
    state = await getState();
    state.syncStatus = {
      ...(state.syncStatus || {}),
      running: true,
      current: p,
      message: p === 'yuketang' ? '正在读取雨课堂（课程、章节、讨论、公告）…' : '正在读取学习通（章节、讨论、作业、考试、任务）…',
      startedAt,
    };
    await saveState(state);

    let res;
    try {
      res = p === 'yuketang' ? await collectYuketang() : await collectChaoxing();
    } catch (e) {
      res = { ok: false, errorType: 'exception', message: (e && e.message) || String(e) };
    }

    state = await getState();
    const now = Date.now();
    state.attemptedAt = now;
    if (res && res.ok && res.data) {
      const data = res.data;
      const warnings = Array.isArray(data.warnings) ? data.warnings : [];
      const prev = state.platforms[p];
      state.platforms[p] = p === 'yuketang' ? normalizeYuketang(data, prev) : normalizeChaoxing(data, prev);
      if (p === 'yuketang' && data.account && data.account.name) {
        state.user = {
          ...state.user,
          name: data.account.name,
          schoolNumber: data.account.schoolNumber || state.user.schoolNumber,
        };
      }
      if (p === 'chaoxing' && data.account && data.account.name) {
        state.user = { ...state.user, name: state.user.name || data.account.name };
      }
      state.sources[p] = {
        status: warnings.length ? 'partial' : 'ok',
        at: now,
        message: `${state.platforms[p].courses.length} 门课程` + (warnings.length ? `，${warnings.length} 项提示` : ''),
        warnings: warnings.slice(0, 20),
      };
      state.syncedAt = now;
      results[p] = { ok: true, courses: state.platforms[p].courses.length, warnings: warnings.length, warningsList: warnings.slice(0, 20) };
    } else {
      const errorType = (res && res.errorType) || 'exception';
      const status = errorType === 'login_required' ? 'login_required' : 'error';
      const message = (res && res.message) || '同步失败';
      state.sources[p] = { ...(state.sources[p] || {}), status, at: now, message };
      results[p] = { ok: false, status, errorType, message };
    }
    await saveState(state);
  }

  state = await getState();
  const stats = computeStats(state);
  const prevKnown = new Set(Array.isArray(state.knownPending) ? state.knownPending : []);
  const hadBaseline = prevKnown.size > 0;
  const newTodos = stats.officialTodos.filter((t) => !prevKnown.has(t.key));

  const anyOk = platforms.some((p) => results[p] && results[p].ok);
  const allOk = platforms.every((p) => results[p] && results[p].ok);
  state.syncStatus = {
    running: false,
    current: null,
    message: allOk ? '同步完成' : anyOk ? '部分平台同步成功' : '同步未成功',
    startedAt,
    finishedAt: Date.now(),
    results,
    ok: anyOk,
    partial: anyOk && !allOk,
  };

  const shouldNotify = !!(state.settings.notifications && hadBaseline && newTodos.length);
  // 先保存同步结果，但不提前推进 knownPending：通知失败时保留旧基线，下次同步还会重试
  if (!shouldNotify) {
    state.knownPending = stats.officialTodos.map((t) => t.key);
  }
  await saveState(state);
  await setBadge(state);

  let notifiedAll = true;
  if (shouldNotify) {
    const latest = await getState();
    const ignoredNow = new Set((latest.ignored || []).map((x) => (typeof x === 'string' ? x : x && x.key)).filter(Boolean));
    const freshNew = newTodos.filter((t) => !ignoredNow.has(t.key));
    notifiedAll = await notifyNewTodos(freshNew);
    if (notifiedAll) {
      // 通知期间用户可能忽略 / 修改了状态，重新读取后只更新 knownPending，避免覆盖并发改动
      state = await getState();
      state.knownPending = computeStats(state).officialTodos.map((t) => t.key);
      await saveState(state);
    } else {
      state = await getState();
    }
  }

  return {
    ok: anyOk,
    results,
    notifiedAll,
    newTodos: newTodos.map((t) => ({ key: t.key, title: t.title, courseName: t.courseName })),
    summary: { officialPending: stats.officialPending, officialTotal: stats.officialTotal, officialDone: stats.officialDone },
    sources: state.sources,
  };
}

// ---------------------------------------------------------------------------
// 提醒检查（由 alarms 触发）
// ---------------------------------------------------------------------------
async function checkReminders() {
  const state = await getState();
  const s = state.settings || DEFAULT_SETTINGS;
  if (!s.notifications) return;
  const now = Date.now();
  const stats = computeStats(state);
  const notified = { ...((state.meta && state.meta.notifiedDeadlines) || {}) };
  const leadMs = Math.max(0, Number(s.deadlineLeadHours) || 0) * 3600 * 1000;
  let count = 0;

  if (leadMs > 0) {
    for (const t of stats.officialTodos) {
      if (!t.deadlineMs) continue;
      const diff = t.deadlineMs - now;
      if (diff <= 0 || diff > leadMs) continue;
      const mark = String(t.deadlineMs);
      if (notified[t.key] === mark) continue;
      const hours = Math.max(1, Math.round(diff / 3600000));
      const eta = hours >= 24 ? `${Math.round(hours / 24)} 天` : `${hours} 小时`;
      const ok = await notify(safeId(`due:${t.key}:${mark}`), `即将截止（还剩 ${eta}）· ${t.courseName}`, `${t.title}\n${t.typeLabel} · ${t.statusLabel} · 截止 ${formatShort(t.deadlineMs)}`);
      if (!ok) continue;
      notified[t.key] = mark;
      count += 1;
      if (count >= 3) break;
    }
  }

  state.meta = { ...(state.meta || {}), notifiedDeadlines: notified };

  const sh = shanghaiNow(now);
  if (s.dailyDigest && sh.time >= (s.digestTime || '20:00') && state.meta.lastDigestDate !== sh.date) {
    let digestOk = true;
    if (stats.officialPending > 0) {
      const titles = stats.officialTodos.slice(0, 3).map((t) => `· ${t.title}`).join('\n');
      digestOk = await notify(safeId(`digest:${sh.date}`), `今日待办 · 还有 ${stats.officialPending} 项`, `${titles}${stats.officialPending > 3 ? `\n…等共 ${stats.officialPending} 项` : ''}`);
    }
    if (digestOk) state.meta.lastDigestDate = sh.date;
  }
  await saveState(state);
}

// ---------------------------------------------------------------------------
// 定时任务
// ---------------------------------------------------------------------------
async function refreshAlarms() {
  try {
    const state = await getState();
    const s = state.settings || DEFAULT_SETTINGS;
    await chrome.alarms.clear('auto-sync');
    const mins = Number(s.autoSyncMinutes) || 0;
    if (mins > 0) {
      chrome.alarms.create('auto-sync', {
        delayInMinutes: Math.max(1, Math.min(5, mins)),
        periodInMinutes: Math.max(30, mins),
      });
    }
    const existing = await chrome.alarms.get('reminder-check');
    if (!existing) {
      chrome.alarms.create('reminder-check', { delayInMinutes: 2, periodInMinutes: 30 });
    }
  } catch (e) {
    /* ignore */
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'auto-sync') {
    runSync(['yuketang', 'chaoxing']).catch(() => {});
  } else if (alarm.name === 'reminder-check') {
    checkReminders().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => {
  (async () => {
    await cleanupLoginWindows().catch(() => {});
    const state = await getState();
    await setBadge(state);
    await refreshAlarms();
  })().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await cleanupLoginWindows().catch(() => {});
    const state = await getState();
    await setBadge(state);
    await refreshAlarms();
  })().catch(() => {});
});

// 点击通知 → 打开看板
chrome.notifications.onClicked.addListener((notifId) => {
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html#todos') });
    chrome.notifications.clear(notifId);
  } catch (e) {
    /* ignore */
  }
});

// ---------------------------------------------------------------------------
// 消息入口
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'GET_STATE': {
          const state = await getState();
          sendResponse({ ok: true, state, version: EXT_VERSION });
          break;
        }
        case 'SYNC': {
          const res = await runSync(msg.platforms);
          sendResponse(res);
          break;
        }
        case 'UPDATE_SETTINGS': {
          const state = await getState();
          state.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}), ...(msg.patch || {}) };
          await saveState(state);
          await refreshAlarms();
          await setBadge(state);
          sendResponse({ ok: true, state });
          break;
        }
        case 'RESET_SEED': {
          const cur = await getState();
          const fresh = seedState();
          // 保留用户已有的外观与提醒偏好，并与默认值合并补齐缺失字段
          fresh.settings = { ...DEFAULT_SETTINGS, ...(cur.settings || {}) };
          await saveState(fresh);
          await refreshAlarms();
          await setBadge(fresh);
          sendResponse({ ok: true, state: fresh });
          break;
        }
        case 'CHECK_REMINDERS': {
          await checkReminders();
          sendResponse({ ok: true });
          break;
        }
        case 'OPEN_DASHBOARD': {
          const hash = msg.hash ? (String(msg.hash).startsWith('#') ? msg.hash : '#' + msg.hash) : '';
          await chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html' + hash), active: true });
          sendResponse({ ok: true });
          break;
        }
        case 'IGNORE_TODO': {
          const key = String(msg.key || '');
          if (!key) { sendResponse({ ok: false, message: '缺少待办标识' }); break; }
          const st = await getState();
          let changed = false;
          if (!Array.isArray(st.ignored)) st.ignored = [];
          if (!st.ignored.some((x) => (typeof x === 'string' ? x : x && x.key) === key)) {
            st.ignored.push({ key, at: Date.now() });
            changed = true;
          }
          // 忽略后从已知待办基线和提醒记录中移除：恢复时再按需加回，避免重复通知
          if (Array.isArray(st.knownPending)) {
            const nextKnown = st.knownPending.filter((x) => String(x) !== key);
            if (nextKnown.length !== st.knownPending.length) {
              st.knownPending = nextKnown;
              changed = true;
            }
          }
          if (!st.meta) st.meta = { notifiedDeadlines: {}, lastDigestDate: '' };
          if (st.meta.notifiedDeadlines && Object.prototype.hasOwnProperty.call(st.meta.notifiedDeadlines, key)) {
            delete st.meta.notifiedDeadlines[key];
            changed = true;
          }
          if (changed) {
            await saveState(st);
            await setBadge(st);
          }
          sendResponse({ ok: true, state: st });
          break;
        }
        case 'RESTORE_TODO': {
          const key = String(msg.key || '');
          if (!key) { sendResponse({ ok: false, message: '缺少待办标识' }); break; }
          const st = await getState();
          let changed = false;
          const ignoredBefore = Array.isArray(st.ignored) ? st.ignored.length : 0;
          st.ignored = (st.ignored || []).filter((x) => (typeof x === 'string' ? x : x && x.key) !== key);
          if (st.ignored.length !== ignoredBefore) changed = true;
          if (!st.meta) st.meta = { notifiedDeadlines: {}, lastDigestDate: '' };
          if (st.meta.notifiedDeadlines && Object.prototype.hasOwnProperty.call(st.meta.notifiedDeadlines, key)) {
            delete st.meta.notifiedDeadlines[key];
            changed = true;
          }
          // 恢复的待办仍属当前官方待办时，立即写回 knownPending 基线，避免下次同步被当成「新增待办」再通知一次
          const stillOfficial = computeStats(st).officialTodos.some((t) => t.key === key);
          if (stillOfficial) {
            if (!Array.isArray(st.knownPending)) st.knownPending = [];
            if (!st.knownPending.includes(key)) {
              st.knownPending.push(key);
              changed = true;
            }
          }
          if (changed) {
            await saveState(st);
            await setBadge(st);
          }
          sendResponse({ ok: true, state: st });
          break;
        }
        case 'LOGIN_START': {
          const platform = String(msg.platform || '');
          // 立即回执：取二维码在后台异步进行，看板通过 LOGIN_STATUS 轮询展示进度
          sendResponse({ ok: true, pending: true });
          (async () => {
            try {
              await markStarting(platform);
              const res = await startLogin(platform);
              console.log('[课业罗盘] LOGIN_START 完成', platform, res && res.ok, res && res.message);
            } catch (e) {
              console.log('[课业罗盘] LOGIN_START 异常', platform, (e && e.message) || String(e));
            }
          })();
          break;
        }
        case 'LOGIN_STATUS': {
          const res = await loginStatus(String(msg.platform || ''));
          sendResponse(res);
          break;
        }
        case 'LOGIN_REFRESH': {
          const res = await refreshLoginQr(String(msg.platform || ''));
          sendResponse(res);
          break;
        }
        case 'LOGIN_STOP': {
          const res = await stopLogin(String(msg.platform || ''));
          sendResponse(res);
          break;
        }
        default:
          sendResponse({ ok: false, message: '未知消息类型' });
      }
    } catch (e) {
      sendResponse({ ok: false, message: (e && e.message) || String(e) });
    }
  })();
  return true;
});

// 开发辅助：便于在 Service Worker 控制台手动触发
self.homeworkCompass = { runSync, checkReminders, getState, buildTodos };
