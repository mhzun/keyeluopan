// 课业罗盘 · 扫码登录会话管理（后台 Service Worker 使用）
//
// 学习通：网页登录页自带扫码（/createqr 出图、/getauthstatus/v2 轮询、/refreshQRCode 续期），
//         我们在最小化窗口里打开登录页，把二维码以 base64 形式回传给看板展示。
// 雨课堂：网页端登录只有账号密码 / 验证码弹窗（接口仅 /passport/userinfo、/passport/login），
//         没有扫码入口，因此雨课堂走「打开登录页 + 后台自动检测登录成功」的降级方案。
import { openHiddenWindow, closeHiddenWindow, safeGetTab } from './hidden.js';

const SESSION_KEY = 'loginSessions';

// 学习通 createqr 的通用出码参数：登录页自身按 fid=-1 出码（实测 fid=-1 返回二维码图片，
// 完全省略 fid 返回错误页；具体学校的 fid 属于机构标识，不应硬编码进代码）
const QR_FID = '-1';

// 二维码（含雨课堂前端渲染码）展示的有效期：过期后自动刷新，刷新失败则明确转为 expired
const QR_TTL_MS = 4 * 60 * 1000;

export const LOGIN_PLATFORMS = {
  chaoxing: {
    label: '学习通',
    loginUrl: 'https://passport2.chaoxing.com/login?refer=https%3A%2F%2Fwww.chaoxing.com%2F', // 通用登录页：不带 fid 适用于任何学校（页面自带二维码按 fid=-1 出码）
    homeUrl: 'https://i.chaoxing.com/base',
    supportsQr: true,
  },
  yuketang: {
    label: '雨课堂',
    loginUrl: 'https://www.yuketang.cn/web/?next=/v2/web/index',
    homeUrl: 'https://www.yuketang.cn/v2/web/index',
    supportsQr: true,
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 注入页面执行的自包含函数（不能引用外部变量）
// ---------------------------------------------------------------------------
function loginExtractQrTokens() {
  const uuidEl = document.getElementById('uuid');
  const encEl = document.getElementById('enc');
  if (!uuidEl || !encEl) return null;
  return { uuid: uuidEl.value || '', enc: encEl.value || '' };
}

async function loginFetchQrImage(uuid, fid) {
  try {
    const res = await fetch('/createqr?uuid=' + encodeURIComponent(uuid) + '&fid=' + encodeURIComponent(fid), { credentials: 'include' });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 1) bin += String.fromCharCode(buf[i]);
    const type = res.headers.get('content-type') || 'image/png';
    return 'data:' + type + ';base64,' + btoa(bin);
  } catch (e) {
    return null;
  }
}

async function loginPollAuthStatus(uuid, enc) {
  try {
    const body = new URLSearchParams({ enc: enc || '', uuid: uuid || '', doubleFactorLogin: '0', forbidotherlogin: '0' });
    const res = await fetch('/getauthstatus/v2', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) return { status: false, type: null, nickname: '', mes: `HTTP ${res.status}` };
    const j = await res.json();
    const d = (j && j.data) || j || {};
    return { status: !!d.status, type: d.type != null ? d.type : null, nickname: d.nickname || '', mes: d.mes || '' };
  } catch (e) {
    return { status: false, type: null, nickname: '', mes: String(e && e.message ? e.message : e) };
  }
}

async function loginRefreshQr() {
  try {
    const res = await fetch('/refreshQRCode', { method: 'POST', credentials: 'include' });
    if (!res.ok) return null;
    const j = await res.json();
    const d = (j && j.data) || j || {};
    if (!d.uuid || !d.enc) return null;
    return { uuid: d.uuid, enc: d.enc };
  } catch (e) {
    return null;
  }
}

function loginCheckChaoxingLoggedIn() {
  // 已在个人空间：直接看 DOM 里有没有用户名节点（比跨域 fetch 可靠）
  if (/i\.chaoxing\.com/.test(location.host)) {
    return Promise.resolve({ loggedIn: !!document.querySelector('.user-name, #siteName') });
  }
  return fetch('https://i.chaoxing.com/base', { credentials: 'include', redirect: 'follow' })
    .then((r) => r.text().then((t) => ({
      loggedIn: !/passport2?\.chaoxing\.com/.test(r.url || '') && /user-name|我的课程|退出登录/.test(t),
    })))
    .catch(() => ({ loggedIn: false }));
}

// 雨课堂登录页（www.yuketang.cn/web/）会在前端把二维码渲染成 data:image PNG；
// 这里直接把页面上已渲染的二维码取回来展示，登录完成与否用课程接口探测。
function loginExtractYuketangQr() {
  const imgs = Array.from(document.querySelectorAll('img')).filter((i) => String(i.src || '').startsWith('data:image/'));
  let best = null;
  for (const i of imgs) {
    const w = i.naturalWidth || 0;
    const h = i.naturalHeight || 0;
    if (!best || w * h > best.w * best.h) best = { src: i.src, w, h };
  }
  if (!best || best.w < 80) return null;
  return { image: best.src };
}

function loginCheckYuketangLoggedIn() {
  return fetch('/v2/api/web/courses/list?identity=2', {
    credentials: 'include',
    headers: { xtbz: 'ykt' }, // 登录态探测只需要 xtbz 标识（实测 courses-list 不需要学校 id）
  })
    .then((r) => ({ ok: r.status === 200 }))
    .catch(() => ({ ok: false }));
}

// ---------------------------------------------------------------------------
// 会话存取（chrome.storage.session，随浏览器关闭清空）
// ---------------------------------------------------------------------------
async function readSessions() {
  try {
    const got = await chrome.storage.session.get(SESSION_KEY);
    return got[SESSION_KEY] || {};
  } catch (e) {
    return {};
  }
}

async function writeSessions(map) {
  try {
    await chrome.storage.session.set({ [SESSION_KEY]: map });
  } catch (e) { /* ignore */ }
}

// 所有会话写入走同一条串行队列：看板会在同一循环里连发两个平台的 LOGIN_START，
// 若「读-改-写」不原子，后写入的平台会把先写入的平台整个覆盖掉（表现为某个平台永远停在 starting）。
let sessionQueue = Promise.resolve();
function withSessionLock(fn) {
  const run = sessionQueue.then(fn, fn);
  sessionQueue = run.then(() => {}, () => {});
  return run;
}

/** 在锁内原子地「读-改-写」整张会话表 */
function mutateSessions(fn) {
  return withSessionLock(async () => {
    const map = await readSessions();
    const out = await fn(map);
    await writeSessions(map);
    return out;
  });
}

/** 「正在发起」超过这个时间仍没有任何进展，就认为发起流程已经卡死 / 被中断 */
const STARTING_STALE_MS = 20000;

/** 记录哪些平台当前正在本 Service Worker 里取码 / 刷新二维码（避免把仍在正常取码的 starting 误判成陈旧） */
const startInflight = new Set();

function isStartingTimedOut(s) {
  if (!s || s.state !== 'starting') return false;
  if (!s.startedAt) return true; // 老数据没有 startedAt：无法判断进度，一律按陈旧处理
  return Date.now() - s.startedAt > STARTING_STALE_MS;
}

function isStaleStarting(s) {
  if (!isStartingTimedOut(s)) return false;
  if (s.platform && startInflight.has(s.platform)) return false;
  return true;
}

function publicSession(s) {
  if (!s) return null;
  const stale = isStaleStarting(s);
  return {
    platform: s.platform,
    state: stale ? 'error' : s.state,
    message: stale ? '登录发起超时或已中断，请重新发起扫码登录。' : (s.message || ''),
    nickname: s.nickname || '',
    hasQr: stale ? false : !!s.image,
    qrImage: stale ? '' : (s.image || ''),
    supportsQr: !!(LOGIN_PLATFORMS[s.platform] && LOGIN_PLATFORMS[s.platform].supportsQr),
    updatedAt: s.updatedAt || 0,
  };
}

async function readSession(platform) {
  const sessions = await readSessions();
  return sessions[platform] || null;
}

function resultOf(session) {
  const pub = publicSession(session);
  return { ok: true, session: pub, state: pub ? pub.state : 'none' };
}

/**
 * 在锁内做条件更新：仅当当前记录存在且满足 check 时才写入 patch（replace=true 时整体覆盖）。
 * 避免轮询 / 手动刷新 / 停止登录并发时，旧结果覆盖新状态。
 */
async function updateSessionIf(platform, check, patch, replace = false) {
  return mutateSessions(async (map) => {
    const cur = map[platform];
    if (!cur || (check && !check(cur))) return cur || null;
    const base = replace ? { platform } : cur;
    const next = { ...base, ...patch, platform, updatedAt: Date.now() };
    map[platform] = next;
    return next;
  });
}

/** 清空二维码相关字段的通用片段，用于失败 / 过期 / 取消路径 */
function emptyQrFields() {
  return { image: '', nickname: '', uuid: '', enc: '', expiresAt: 0 };
}

/** 把陈旧 starting 会话关闭残留窗口并转为可重试的 error，返回最新会话 */
async function settleStaleStarting(platform) {
  let closeTarget = null;
  const next = await mutateSessions(async (map) => {
    const cur = map[platform];
    if (!isStaleStarting(cur)) return cur || null;
    if (cur.windowId != null || cur.tabId != null) closeTarget = { windowId: cur.windowId, tabId: cur.tabId };
    const nextS = {
      platform,
      state: 'error',
      message: '登录发起超时或已中断，请重新发起扫码登录。',
      startedAt: 0,
      updatedAt: Date.now(),
      ...emptyQrFields(),
      tabId: null,
      windowId: null,
    };
    map[platform] = nextS;
    return nextS;
  });
  if (closeTarget) await closeHiddenWindow(closeTarget);
  return next;
}

/** 确认登录成功：清空二维码与窗口句柄，关闭取码窗口；仅对仍在进行中的会话生效 */
async function confirmSession(platform, tabId, patch = {}) {
  let closeTarget = null;
  const next = await mutateSessions(async (map) => {
    const cur = map[platform];
    if (!cur) return null;
    if (tabId != null && cur.tabId !== tabId) return cur;
    if (['confirmed', 'starting', 'error', 'dead', 'expired'].includes(cur.state)) return cur;
    if (cur.windowId != null || cur.tabId != null) closeTarget = { windowId: cur.windowId, tabId: cur.tabId };
    const nextS = {
      platform,
      state: 'confirmed',
      message: patch.message || '扫码登录成功',
      nickname: patch.nickname || '',
      startedAt: 0,
      updatedAt: Date.now(),
      ...emptyQrFields(),
      tabId: null,
      windowId: null,
    };
    map[platform] = nextS;
    return nextS;
  });
  if (closeTarget) await closeHiddenWindow(closeTarget);
  return next;
}

/** 登录页被用户关掉：关闭残留窗口、清理句柄并标记 dead */
async function markDead(platform, prev) {
  let closeTarget = null;
  const next = await mutateSessions(async (map) => {
    const cur = map[platform];
    if (!cur || (prev && cur.tabId !== prev.tabId)) return cur || null;
    if (cur.windowId != null || cur.tabId != null) closeTarget = { windowId: cur.windowId, tabId: cur.tabId };
    const nextS = {
      platform,
      state: 'dead',
      message: '登录页面已被关闭，请重新发起扫码登录。',
      startedAt: 0,
      updatedAt: Date.now(),
      ...emptyQrFields(),
      tabId: null,
      windowId: null,
    };
    map[platform] = nextS;
    return nextS;
  });
  if (closeTarget) await closeHiddenWindow(closeTarget);
  return next;
}

/** 二维码过期 / 续期失败：关闭取码窗口、清理句柄与旧二维码，转为 expired（可点刷新重新取码） */
async function expireSession(platform, prev, message, check) {
  let closeTarget = null;
  const next = await mutateSessions(async (map) => {
    const cur = map[platform];
    if (!cur || (check && !check(cur))) return cur || null;
    if (cur.windowId != null || cur.tabId != null) closeTarget = { windowId: cur.windowId, tabId: cur.tabId };
    const nextS = {
      platform,
      state: 'expired',
      message,
      startedAt: 0,
      updatedAt: Date.now(),
      ...emptyQrFields(),
      tabId: null,
      windowId: null,
    };
    map[platform] = nextS;
    return nextS;
  });
  if (closeTarget) await closeHiddenWindow(closeTarget);
  return next;
}

/** 在指定标签页里执行自包含函数；失败（例如标签页被关闭）返回 null */
async function runInTab(tabId, func, args) {
  if (tabId == null) return null;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args: args || [] });
    return res && res[0] ? res[0].result : null;
  } catch (e) {
    return null;
  }
}

/**
 * 立即写入「正在发起」标记，让看板马上有反馈。
 * 必须覆盖写入并清掉上一轮遗留的窗口 / 二维码句柄：否则 doStartLogin 的「复用已有会话」
 * 会拿到一个早已失效的窗口，看板会永远转圈且留下看不见的最小化窗口。
 */
export async function markStarting(platform) {
  startInflight.add(platform);
  try {
    return await mutateSessions(async (map) => {
      const cur = map[platform];
      if (cur && (cur.windowId != null || cur.tabId != null)) {
        // 上一轮残留的取码窗口已经没有用了，先关掉再重置记录，避免窗口泄漏
        await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
      }
      const next = {
        platform,
        state: 'starting',
        startedAt: Date.now(),
        ...emptyQrFields(),
        message: '正在打开登录页并获取二维码…',
        tabId: null,
        windowId: null,
        updatedAt: Date.now(),
      };
      map[platform] = next;
      return next;
    });
  } catch (e) {
    startInflight.delete(platform);
    throw e;
  }
}

/**
 * 写入会话。replace=true 时整体覆盖（用于 starting / error 这类需要清掉旧句柄的状态），
 * 否则与旧记录合并。
 */
async function saveSession(platform, patch, replace = false) {
  return mutateSessions(async (map) => {
    const cur = replace ? { platform } : map[platform] || { platform };
    const next = { ...cur, ...patch, platform, updatedAt: Date.now() };
    map[platform] = next;
    return next;
  });
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------
export async function startLogin(platform) {
  const conf = LOGIN_PLATFORMS[platform];
  if (!conf) {
    // background 在调用前可能已 markStarting 写入 startInflight，未知平台提前返回时也要清理
    startInflight.delete(platform);
    return { ok: false, message: '未知平台' };
  }
  startInflight.add(platform);
  try {
    return await doStartLogin(platform, conf);
  } catch (e) {
    const message = (e && e.message) || String(e);
    console.log('[课业罗盘] startLogin 失败', platform, message);
    const next = await saveSession(platform, {
      state: 'error',
      message: '发起登录失败：' + message,
      startedAt: 0,
      ...emptyQrFields(),
      tabId: null,
      windowId: null,
    }, true);
    return { ok: false, message, session: publicSession(next) };
  } finally {
    startInflight.delete(platform);
  }
}

async function doStartLogin(platform, conf) {
  let hidden = null;
  const errorPatch = (message) => ({
    state: 'error',
    message,
    startedAt: 0,
    ...emptyQrFields(),
    tabId: null,
    windowId: null,
  });
  /** 只有当前会话仍属于本次认领的窗口时才写入，防止被新一次 LOGIN_START 取代后旧流程回写覆盖 */
  const applyAttempt = (check, patch, replace = false) => mutateSessions(async (map) => {
    const cur = map[platform];
    if (!cur || !hidden || cur.tabId !== hidden.tabId || !check(cur)) {
      return { applied: false, session: cur || null };
    }
    const base = replace ? { platform } : cur;
    const nextS = { ...base, ...patch, platform, updatedAt: Date.now() };
    map[platform] = nextS;
    return { applied: true, session: nextS };
  });
  const failStart = async (message, target) => {
    const h = target === undefined ? hidden : target;
    if (h) await closeHiddenWindow(h);
    console.log('[课业罗盘] 发起登录失败', platform, message);
    let next = null;
    if (h && h.tabId != null && hidden && h.tabId === hidden.tabId) {
      const r = await applyAttempt(() => true, errorPatch(message), true);
      next = r.session;
    } else {
      next = await mutateSessions(async (map) => {
        const cur = map[platform];
        if (cur && (cur.tabId != null || cur.state === 'confirmed')) return cur;
        const nextS = { platform, ...errorPatch(message), updatedAt: Date.now() };
        map[platform] = nextS;
        return nextS;
      });
    }
    return { ok: false, message, session: publicSession(next) };
  };

  try {
    // 在会话锁内原子完成「复用已有会话 / 清理旧窗口 / 打开新窗口并写入句柄」，
    // 避免两个并发 LOGIN_START 各开一个窗口或互相覆盖句柄。
    const claimed = await mutateSessions(async (map) => {
      const cur = map[platform];
      if (cur && (cur.windowId != null || cur.tabId != null)) {
        if (isStartingTimedOut(cur)) {
          await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
          cur.tabId = null;
          cur.windowId = null;
        } else if (cur.state !== 'confirmed' && cur.state !== 'error' && cur.tabId != null) {
          const t = await safeGetTab(cur.tabId);
          if (t) return { reused: cur };
          await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
          cur.tabId = null;
          cur.windowId = null;
        } else {
          // 上一轮已确认 / 已失败的残留窗口先关掉，避免窗口泄漏
          await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
          cur.tabId = null;
          cur.windowId = null;
        }
      }

      // 先在最小化窗口里打开平台首页探一次登录态：已登录就直接确认，
      // 避免对着已登录的会话找二维码（登录页会跳回首页导致取码失败）。
      const opened = await openHiddenWindow(conf.homeUrl);
      if (opened.tabId == null) {
        if (opened.windowId != null) await closeHiddenWindow(opened);
        const failed = {
          platform,
          state: 'error',
          startedAt: 0,
          message: '登录窗口创建失败',
          ...emptyQrFields(),
          tabId: null,
          windowId: null,
          updatedAt: Date.now(),
        };
        map[platform] = failed;
        return { failed: '登录窗口创建失败', session: failed };
      }
      const next = {
        platform,
        state: 'starting',
        startedAt: Date.now(),
        ...emptyQrFields(),
        message: '正在打开登录页并获取二维码…',
        tabId: opened.tabId,
        windowId: opened.windowId,
        updatedAt: Date.now(),
      };
      map[platform] = next;
      return { hidden: opened };
    });

    if (claimed.reused) {
      console.log('[课业罗盘] 复用已有登录会话', platform);
      return { ok: true, session: publicSession(claimed.reused), reused: true };
    }
    if (claimed.failed) {
      console.log('[课业罗盘] 发起登录失败', platform, claimed.failed);
      return { ok: false, message: claimed.failed, session: publicSession(claimed.session) };
    }
    hidden = claimed.hidden;
    console.log('[课业罗盘] 登录窗口', platform, hidden.windowId, hidden.tabId);

    const homeStart = Date.now();
    let homeReady = false;
    let homeUrl = '';
    while (Date.now() - homeStart < 25000) {
      const t = await safeGetTab(hidden.tabId);
      if (!t) return failStart('登录窗口被意外关闭', hidden);
      homeUrl = t.url || '';
      if (t.status === 'complete') { homeReady = true; break; }
      await sleep(400);
    }
    if (homeReady) {
      const probeFn = platform === 'chaoxing' ? loginCheckChaoxingLoggedIn : loginCheckYuketangLoggedIn;
      const pv = await runInTab(hidden.tabId, probeFn);
      if (pv && (pv.loggedIn || pv.ok)) {
        console.log('[课业罗盘] 检测到已登录，直接确认', platform);
        const r = await applyAttempt((cur) => cur.state === 'starting', {
          state: 'confirmed',
          message: '检测到登录态有效，无需扫码',
          startedAt: 0,
          ...emptyQrFields(),
          tabId: null,
          windowId: null,
        }, true);
        await closeHiddenWindow(hidden);
        if (!r.applied) {
          return r.session
            ? { ok: true, session: publicSession(r.session) }
            : { ok: false, message: '登录已取消' };
        }
        return { ok: true, session: publicSession(r.session), confirmed: true };
      }
    }

    // 未登录：确保停在登录页上再取二维码
    const onLoginPage = platform === 'chaoxing'
      ? /passport2?\.chaoxing\.com/.test(homeUrl)
      : /yuketang\.cn\/web\//.test(homeUrl);
    if (!onLoginPage) {
      await chrome.tabs.update(hidden.tabId, { url: conf.loginUrl });
      await sleep(1200);
    }

    // 学习通：在登录页上取二维码；若登录页把已登录会话跳走，则探测登录态后直接确认
    if (platform === 'chaoxing') {
      console.log('[课业罗盘] 学习通登录窗口', hidden.windowId, hidden.tabId);
      const start = Date.now();
      let ready = false;
      let lastUrl = '';
      let lastStatus = 0;
      while (Date.now() - start < 25000) {
        const t = await safeGetTab(hidden.tabId);
        if (!t) return failStart('登录窗口被意外关闭', hidden);
        lastUrl = t.url || '';
        lastStatus = t.status;
        if (t.status === 'complete' && /passport2?\.chaoxing\.com/.test(t.url || '')) { ready = true; break; }
        await sleep(400);
      }
      if (!ready) {
        // 没停在登录页：可能已登录被跳走，探一次登录态
        const pv = await runInTab(hidden.tabId, loginCheckChaoxingLoggedIn);
        if (pv && pv.loggedIn) {
          console.log('[课业罗盘] 学习通已登录，直接确认');
          const r = await applyAttempt((cur) => cur.state === 'starting', {
            state: 'confirmed',
            message: '检测到登录态有效，无需扫码',
            startedAt: 0,
            ...emptyQrFields(),
            tabId: null,
            windowId: null,
          }, true);
          await closeHiddenWindow(hidden);
          if (!r.applied) {
            return r.session
              ? { ok: true, session: publicSession(r.session) }
              : { ok: false, message: '登录已取消' };
          }
          return { ok: true, session: publicSession(r.session), confirmed: true };
        }
        return failStart(`学习通登录页加载超时（页面 ${lastStatus} · ${lastUrl.slice(0, 60)}）`, hidden);
      }
      const tokens = await runInTab(hidden.tabId, loginExtractQrTokens);
      if (!tokens || !tokens.uuid) return failStart('未能从学习通登录页取得二维码参数', hidden);
      const image = await runInTab(hidden.tabId, loginFetchQrImage, [tokens.uuid, QR_FID]);
      if (!image) return failStart('学习通二维码图片获取失败', hidden);
      const r = await applyAttempt((cur) => cur.state === 'starting', {
        state: 'waiting', startedAt: 0, windowId: hidden.windowId, tabId: hidden.tabId,
        uuid: tokens.uuid, enc: tokens.enc, image, nickname: '', message: '请使用学习通 App 扫码登录',
        expiresAt: Date.now() + QR_TTL_MS,
      });
      if (!r.applied) {
        await closeHiddenWindow(hidden);
        return r.session
          ? { ok: true, session: publicSession(r.session) }
          : { ok: false, message: '登录已取消' };
      }
      return { ok: true, session: publicSession(r.session) };
    }

    // 雨课堂：取页面上渲染好的二维码
    const start = Date.now();
    let image = null;
    let lastUrl = '';
    let lastStatus = 0;
    while (Date.now() - start < 25000) {
      const t = await safeGetTab(hidden.tabId);
      if (!t) return failStart('登录窗口被意外关闭', hidden);
      lastUrl = t.url || '';
      lastStatus = t.status;
      if (t.status === 'complete') {
        const v = await runInTab(hidden.tabId, loginExtractYuketangQr);
        if (v && v.image) { image = v.image; break; }
      }
      await sleep(500);
    }
    if (!image) return failStart(`雨课堂二维码获取失败（页面 ${lastStatus} · ${lastUrl.slice(0, 60)}），请重试`, hidden);
    console.log('[课业罗盘] 雨课堂二维码已取回', image.length);
    const r = await applyAttempt((cur) => cur.state === 'starting', {
      state: 'waiting', startedAt: 0, windowId: hidden.windowId, tabId: hidden.tabId, image,
      nickname: '', message: '请使用微信或雨课堂 App 扫码登录；首次使用需先关注公众号',
      expiresAt: Date.now() + QR_TTL_MS, uuid: '', enc: '',
    });
    if (!r.applied) {
      await closeHiddenWindow(hidden);
      return r.session
        ? { ok: true, session: publicSession(r.session) }
        : { ok: false, message: '登录已取消' };
    }
    return { ok: true, session: publicSession(r.session) };
  } catch (e) {
    return await failStart('发起登录失败：' + ((e && e.message) || String(e)));
  }
}

export async function loginStatus(platform) {
  let s = await readSession(platform);
  if (!s) return { ok: true, session: null, state: 'none' };

  // 陈旧 starting：关闭残留窗口、清理句柄并转为可重试的 error
  if (isStaleStarting(s)) {
    s = await settleStaleStarting(platform);
    return resultOf(s);
  }
  if (['confirmed', 'starting', 'error', 'expired', 'dead'].includes(s.state)) {
    return resultOf(s);
  }

  const t = s.tabId != null ? await safeGetTab(s.tabId) : null;
  if (!t) {
    const next = await markDead(platform, s);
    return resultOf(next);
  }

  if (platform === 'chaoxing') {
    // 扫码确认后登录页会跳走：视为登录成功，立刻关窗口，登录态交给随后的同步校验
    if (!/passport2?\.chaoxing\.com/.test(t.url || '')) {
      const next = await confirmSession(platform, s.tabId, { message: '扫码登录成功' });
      return resultOf(next);
    }
    const st = await runInTab(s.tabId, loginPollAuthStatus, [s.uuid, s.enc]);
    if (!st) {
      const still = await safeGetTab(s.tabId);
      if (!still) return resultOf(await markDead(platform, s));
      return resultOf(await readSession(platform) || s);
    }
    if (st.status) {
      const next = await confirmSession(platform, s.tabId, { message: '扫码登录成功', nickname: st.nickname });
      return resultOf(next);
    }
    if (st.type === 4) {
      const next = await updateSessionIf(
        platform,
        (cur) => cur.tabId === s.tabId && cur.uuid === s.uuid && cur.state !== 'confirmed' && cur.state !== 'starting',
        { state: 'scanned', nickname: st.nickname || '', message: '已扫码，请在手机上确认登录' }
      );
      return resultOf(next || await readSession(platform));
    }
    if (st.type === 2) {
      // 二维码失效 → 续期；续期失败明确置为 expired 并清空旧二维码
      const fresh = await runInTab(s.tabId, loginRefreshQr);
      let image = null;
      if (fresh && fresh.uuid) {
        image = await runInTab(s.tabId, loginFetchQrImage, [fresh.uuid, QR_FID]);
      }
      if (fresh && fresh.uuid && image) {
        const next = await updateSessionIf(
          platform,
          (cur) => cur.tabId === s.tabId && cur.uuid === s.uuid && cur.state !== 'confirmed' && cur.state !== 'starting',
          {
            state: 'waiting', uuid: fresh.uuid, enc: fresh.enc, image,
            expiresAt: Date.now() + QR_TTL_MS, message: '二维码已刷新，请重新扫码',
          }
        );
        return resultOf(next || await readSession(platform));
      }
      const next = await expireSession(
        platform,
        s,
        '二维码已失效且自动续期失败，请点击「刷新二维码」重新获取',
        (cur) => cur.tabId === s.tabId && cur.uuid === s.uuid && cur.state !== 'confirmed'
      );
      return resultOf(next || await readSession(platform));
    }
    if (st.type === 6 || st.type === 7) {
      const next = await updateSessionIf(
        platform,
        (cur) => cur.tabId === s.tabId && cur.uuid === s.uuid && cur.state !== 'confirmed' && cur.state !== 'starting',
        { state: 'waiting', message: st.mes || '扫码被取消，请重新扫码' }
      );
      return resultOf(next || await readSession(platform));
    }
    return resultOf(await readSession(platform) || s);
  }

  // 雨课堂：课程接口探测登录态；二维码到期则刷新页面重取
  const chk = await runInTab(s.tabId, loginCheckYuketangLoggedIn);
  if (!chk) {
    const still = await safeGetTab(s.tabId);
    if (!still) return resultOf(await markDead(platform, s));
  }
  // 探测期间会话可能已被停止 / 确认 / 手动刷新，重新读取最新记录再决定
  const latest = await readSession(platform);
  if (!latest) return { ok: true, session: null, state: 'none' };
  if (['confirmed', 'starting', 'error', 'expired', 'dead'].includes(latest.state)) return resultOf(latest);

  if (chk && chk.ok) {
    const next = await confirmSession(platform, latest.tabId, { message: '雨课堂登录成功' });
    return resultOf(next);
  }

  if (latest.expiresAt && Date.now() > latest.expiresAt) {
    try { await chrome.tabs.reload(latest.tabId); } catch (e) { /* ignore */ }
    await sleep(2500);
    const mid = await readSession(platform);
    if (!mid || mid.expiresAt !== latest.expiresAt || mid.state !== latest.state) return resultOf(mid);
    const v = await runInTab(latest.tabId, loginExtractYuketangQr);
    if (v && v.image) {
      const next = await updateSessionIf(
        platform,
        (cur) => cur.tabId === latest.tabId && cur.expiresAt === latest.expiresAt && cur.state === latest.state,
        { state: 'waiting', image: v.image, expiresAt: Date.now() + QR_TTL_MS, message: '二维码已刷新，请重新扫码' }
      );
      return resultOf(next || await readSession(platform));
    }
    const next = await expireSession(
      platform,
      latest,
      '二维码已过期且自动刷新失败，请点击「刷新二维码」重新获取',
      (cur) => cur.tabId === latest.tabId && cur.expiresAt === latest.expiresAt && cur.state !== 'confirmed'
    );
    return resultOf(next || await readSession(platform));
  }

  const qr = await runInTab(latest.tabId, loginExtractYuketangQr);
  if (qr && qr.image && qr.image !== latest.image) {
    const next = await updateSessionIf(
      platform,
      (cur) => cur.tabId === latest.tabId && cur.state === latest.state,
      { image: qr.image }
    );
    return resultOf(next || await readSession(platform));
  }
  return resultOf(latest);
}

/** 轮询等待指定标签页加载完成并满足 readyFn(url) */
async function waitLoginTab(tabId, readyFn, timeoutMs) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const t = await safeGetTab(tabId);
    if (!t) return null;
    last = t;
    if (t.status === 'complete' && (!readyFn || readyFn(t.url || ''))) return t;
    await sleep(400);
  }
  return last;
}

/** 轮询从雨课堂登录页提取前端渲染的二维码 */
async function waitYuketangQr(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await runInTab(tabId, loginExtractYuketangQr);
    if (v && v.image) return v.image;
    await sleep(400);
  }
  return '';
}

/** 轮询从学习通登录页表单里提取二维码参数 */
async function waitChaoxingTokens(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await safeGetTab(tabId);
    if (!t) return null;
    const tokens = await runInTab(tabId, loginExtractQrTokens);
    if (tokens && tokens.uuid) return tokens;
    await sleep(400);
  }
  return null;
}

export async function refreshLoginQr(platform) {
  const conf = LOGIN_PLATFORMS[platform];
  if (!conf) return { ok: false, message: '未知平台', session: null };
  if (startInflight.has(platform)) {
    const cur = await readSession(platform);
    return { ok: false, message: '二维码正在获取中，请稍候再试', session: publicSession(cur) };
  }
  startInflight.add(platform);
  try {
    const initial = await readSession(platform);
    if (!initial) return { ok: false, message: '登录会话不存在，请重新发起', session: null };
    if (initial.state === 'confirmed') return { ok: true, session: publicSession(initial), state: 'confirmed' };

    // 在锁内：清空旧二维码并认领/复用取码窗口（一次只允许一个取码流程，避免开重复窗口）
    let hidden = null;
    let reused = false;
    const claim = await mutateSessions(async (map) => {
      const cur = map[platform];
      if (!cur) return { missing: true };
      // 等锁期间可能已经被扫码确认成功：直接返回最新会话，不能再覆盖成 starting
      if (cur.state === 'confirmed') return { confirmed: true, session: cur };
      let liveTab = null;
      if (cur.tabId != null) liveTab = await safeGetTab(cur.tabId);
      if (liveTab && isStartingTimedOut(cur)) {
        // 上一轮 starting 已陈旧：旧窗口不再复用，关掉后重新打开
        await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
        liveTab = null;
      }
      if (liveTab) {
        hidden = { windowId: cur.windowId != null ? cur.windowId : null, tabId: cur.tabId };
        reused = true;
      } else {
        if (cur.windowId != null || cur.tabId != null) {
          await closeHiddenWindow({ windowId: cur.windowId, tabId: cur.tabId });
        }
        const opened = await openHiddenWindow(conf.loginUrl);
        if (opened.tabId == null) {
          if (opened.windowId != null) await closeHiddenWindow(opened);
          const failed = {
            platform,
            state: 'error',
            startedAt: 0,
            message: '二维码刷新失败：登录窗口创建失败，请重试',
            ...emptyQrFields(),
            tabId: null,
            windowId: null,
            updatedAt: Date.now(),
          };
          map[platform] = failed;
          return { failed: '登录窗口创建失败', session: failed };
        }
        hidden = opened;
      }
      const nextS = {
        ...cur,
        platform,
        state: 'starting',
        startedAt: Date.now(),
        ...emptyQrFields(),
        message: '正在刷新二维码…',
        tabId: hidden.tabId,
        windowId: hidden.windowId,
        updatedAt: Date.now(),
      };
      map[platform] = nextS;
      return { hidden };
    });

    if (claim.missing) return { ok: false, message: '登录会话不存在，请重新发起', session: null };
    if (claim.confirmed) return { ok: true, session: publicSession(claim.session), state: 'confirmed' };
    if (claim.failed) return { ok: false, message: claim.failed, session: publicSession(claim.session) };
    hidden = claim.hidden;

    let result = null;
    let errorMessage = '';
    try {
      const tab = await safeGetTab(hidden.tabId);
      if (!tab) throw new Error('登录页面已被意外关闭');
      if (platform === 'yuketang') {
        const onLogin = /yuketang\.cn\/web\//.test(tab.url || '');
        if (!reused || !onLogin) {
          await chrome.tabs.update(hidden.tabId, { url: conf.loginUrl });
          await waitLoginTab(hidden.tabId, (u) => /yuketang\.cn\/web\//.test(u), 15000);
        }
        if (reused) {
          try { await chrome.tabs.reload(hidden.tabId); } catch (e) { /* ignore */ }
        }
        const image = await waitYuketangQr(hidden.tabId, 12000);
        if (!image) throw new Error('未能从登录页取得二维码');
        result = { image };
      } else {
        const tryRefresh = async () => {
          const fresh = await runInTab(hidden.tabId, loginRefreshQr);
          if (!fresh || !fresh.uuid) return null;
          const image = await runInTab(hidden.tabId, loginFetchQrImage, [fresh.uuid, QR_FID]);
          if (!image) return null;
          return { uuid: fresh.uuid, enc: fresh.enc, image };
        };
        const tryFromLoginPage = async () => {
          await waitLoginTab(hidden.tabId, (u) => /passport2?\.chaoxing\.com/.test(u), 15000);
          const tokens = await waitChaoxingTokens(hidden.tabId, 8000);
          if (!tokens) return null;
          const image = await runInTab(hidden.tabId, loginFetchQrImage, [tokens.uuid, QR_FID]);
          if (!image) return null;
          return { uuid: tokens.uuid, enc: tokens.enc, image };
        };
        const onLogin = /passport2?\.chaoxing\.com/.test(tab.url || '');
        if (reused && onLogin) {
          result = await tryRefresh();
          if (!result) {
            await chrome.tabs.update(hidden.tabId, { url: conf.loginUrl });
            result = await tryFromLoginPage();
          }
        } else {
          if (!onLogin) await chrome.tabs.update(hidden.tabId, { url: conf.loginUrl });
          result = await tryFromLoginPage();
        }
        if (!result) throw new Error('二维码续期失败');
      }
    } catch (e) {
      errorMessage = (e && e.message) || String(e);
    }

    const marker = (cur) => cur.state === 'starting' && cur.tabId === hidden.tabId;

    if (!result) {
      const message = (LOGIN_PLATFORMS[platform].label || platform) + '二维码刷新失败：' + (errorMessage || '未知原因') + '，请点击「刷新二维码」重试';
      const next = await updateSessionIf(platform, marker, {
        state: 'expired',
        startedAt: 0,
        message,
        ...emptyQrFields(),
        tabId: null,
        windowId: null,
      }, true);
      await closeHiddenWindow(hidden);
      return { ok: false, message, session: publicSession(next) };
    }

    const patch = platform === 'yuketang'
      ? {
          state: 'waiting', image: result.image, expiresAt: Date.now() + QR_TTL_MS,
          message: '二维码已刷新，请重新扫码', uuid: '', enc: '',
        }
      : {
          state: 'waiting', uuid: result.uuid, enc: result.enc, image: result.image,
          expiresAt: Date.now() + QR_TTL_MS, message: '二维码已刷新，请重新扫码',
        };
    const next = await updateSessionIf(platform, marker, patch);
    if (!next || next.state !== 'waiting') {
      // 刷新期间会话被停止 / 确认（例如扫码已成功），关闭本轮窗口但不覆盖最新状态
      await closeHiddenWindow(hidden);
      const cur = next || (await readSession(platform));
      if (!cur) return { ok: false, message: '登录已取消，请重新发起', session: null };
      return { ok: true, session: publicSession(cur), state: publicSession(cur).state };
    }
    return { ok: true, session: publicSession(next), state: 'waiting' };
  } finally {
    startInflight.delete(platform);
  }
}

export async function stopLogin(platform) {
  let closeTarget = null;
  await mutateSessions(async (map) => {
    const s = map[platform];
    if (s) {
      if (s.windowId != null || s.tabId != null) closeTarget = { windowId: s.windowId, tabId: s.tabId };
      delete map[platform];
    }
  });
  if (closeTarget) await closeHiddenWindow(closeTarget);
  return { ok: true };
}

/** 浏览器启动时清理上次残留的登录窗口，避免留下看不见的 minimized 窗口 */
export async function cleanupLoginWindows() {
  const targets = [];
  await mutateSessions(async (map) => {
    for (const platform of Object.keys(map)) {
      const s = map[platform] || {};
      if (s.windowId != null || s.tabId != null) targets.push({ windowId: s.windowId, tabId: s.tabId });
      delete map[platform];
    }
  });
  for (const h of targets) {
    await closeHiddenWindow(h);
  }
  return { ok: true };
}
