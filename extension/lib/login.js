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

function publicSession(s) {
  if (!s) return null;
  return {
    platform: s.platform,
    state: s.state,
    message: s.message || '',
    nickname: s.nickname || '',
    hasQr: !!s.image,
    qrImage: s.image || '',
    supportsQr: !!(LOGIN_PLATFORMS[s.platform] && LOGIN_PLATFORMS[s.platform].supportsQr),
    updatedAt: s.updatedAt || 0,
  };
}

/** 立即写入「正在发起」标记，让看板马上有反馈 */
export async function markStarting(platform) {
  return saveSession(platform, { state: 'starting', image: '', nickname: '', message: '正在打开登录页并获取二维码…' });
}

async function saveSession(platform, patch) {
  const map = await readSessions();
  const cur = map[platform] || { platform };
  const next = { ...cur, ...patch, platform, updatedAt: Date.now() };
  map[platform] = next;
  await writeSessions(map);
  return next;
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------
export async function startLogin(platform) {
  const conf = LOGIN_PLATFORMS[platform];
  if (!conf) return { ok: false, message: '未知平台' };
  try {
    return await doStartLogin(platform, conf);
  } catch (e) {
    const message = (e && e.message) || String(e);
    console.log('[课业罗盘] startLogin 失败', platform, message);
    await saveSession(platform, { state: 'error', message: '发起登录失败：' + message });
    return { ok: false, message };
  }
}

async function doStartLogin(platform, conf) {
  const failStart = async (message, hidden) => {
    if (hidden) await closeHiddenWindow(hidden);
    console.log('[课业罗盘] 发起登录失败', platform, message);
    await saveSession(platform, { state: 'error', message });
    return { ok: false, message };
  };
  const sessions = await readSessions();
  const existing = sessions[platform];
  if (existing && existing.state !== 'confirmed' && existing.state !== 'error' && existing.tabId != null) {
    const t = await safeGetTab(existing.tabId);
    if (t) {
      console.log('[课业罗盘] 复用已有登录会话', platform);
      return { ok: true, session: publicSession(existing), reused: true };
    }
    await closeHiddenWindow({ windowId: existing.windowId, tabId: existing.tabId });
  }

  // 先在最小化窗口里打开平台首页探一次登录态：已登录就直接确认，
  // 避免对着已登录的会话找二维码（登录页会跳回首页导致取码失败）。
  const hidden = await openHiddenWindow(conf.homeUrl);
  console.log('[课业罗盘] 登录窗口', platform, hidden.windowId, hidden.tabId);
  if (hidden.tabId == null) return failStart('登录窗口创建失败');
  const homeStart = Date.now();
  let homeReady = false;
  let homeUrl = '';
  while (Date.now() - homeStart < 25000) {
    const t = await safeGetTab(hidden.tabId);
    if (!t) return failStart('登录窗口被意外关闭', hidden);
    homeUrl = t.url || '';
    if (t.status === 'complete') { homeReady = true; break; }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (homeReady) {
    const probeFn = platform === 'chaoxing' ? loginCheckChaoxingLoggedIn : loginCheckYuketangLoggedIn;
    const pr = await chrome.scripting.executeScript({ target: { tabId: hidden.tabId }, world: 'MAIN', func: probeFn });
    const pv = pr && pr[0] && pr[0].result;
    if (pv && (pv.loggedIn || pv.ok)) {
      console.log('[课业罗盘] 检测到已登录，直接确认', platform);
      const next = await saveSession(platform, { state: 'confirmed', message: '检测到登录态有效，无需扫码' });
      await closeHiddenWindow(hidden);
      return { ok: true, session: publicSession(next), confirmed: true };
    }
  }

  // 未登录：确保停在登录页上再取二维码
  const onLoginPage = platform === 'chaoxing'
    ? /passport2?\.chaoxing\.com/.test(homeUrl)
    : /yuketang\.cn\/web\//.test(homeUrl);
  if (!onLoginPage) {
    await chrome.tabs.update(hidden.tabId, { url: conf.loginUrl });
    await new Promise((r) => setTimeout(r, 1200));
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
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!ready) {
      // 没停在登录页：可能已登录被跳走，探一次登录态
      const pr = await chrome.scripting.executeScript({ target: { tabId: hidden.tabId }, world: 'MAIN', func: loginCheckChaoxingLoggedIn });
      const pv = pr && pr[0] && pr[0].result;
      if (pv && pv.loggedIn) {
        console.log('[课业罗盘] 学习通已登录，直接确认');
        const next = await saveSession(platform, { state: 'confirmed', message: '检测到登录态有效，无需扫码' });
        await closeHiddenWindow(hidden);
        return { ok: true, session: publicSession(next), confirmed: true };
      }
      return failStart(`学习通登录页加载超时（页面 ${lastStatus} · ${lastUrl.slice(0, 60)}）`, hidden);
    }
    const res = await chrome.scripting.executeScript({ target: { tabId: hidden.tabId }, world: 'MAIN', func: loginExtractQrTokens });
    const tokens = res && res[0] && res[0].result;
    if (!tokens || !tokens.uuid) return failStart('未能从学习通登录页取得二维码参数', hidden);
    const qrRes = await chrome.scripting.executeScript({ target: { tabId: hidden.tabId }, world: 'MAIN', func: loginFetchQrImage, args: [tokens.uuid, QR_FID] });
    const image = qrRes && qrRes[0] && qrRes[0].result;
    if (!image) return failStart('学习通二维码图片获取失败', hidden);
    const session = await saveSession(platform, {
      state: 'waiting', windowId: hidden.windowId, tabId: hidden.tabId,
      uuid: tokens.uuid, enc: tokens.enc, image, nickname: '', message: '请使用学习通 App 扫码登录',
    });
    return { ok: true, session: publicSession(session) };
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
      const res = await chrome.scripting.executeScript({ target: { tabId: hidden.tabId }, world: 'MAIN', func: loginExtractYuketangQr });
      const v = res && res[0] && res[0].result;
      if (v && v.image) { image = v.image; break; }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!image) return failStart(`雨课堂二维码获取失败（页面 ${lastStatus} · ${lastUrl.slice(0, 60)}），请重试`, hidden);
  console.log('[课业罗盘] 雨课堂二维码已取回', image.length);
  const session = await saveSession(platform, {
    state: 'waiting', windowId: hidden.windowId, tabId: hidden.tabId, image,
    nickname: '', message: '请使用微信或雨课堂 App 扫码登录；首次使用需先关注公众号',
    expiresAt: Date.now() + 4 * 60 * 1000,
  });
  return { ok: true, session: publicSession(session) };
}

export async function loginStatus(platform) {
  const sessions = await readSessions();
  const s = sessions[platform];
  if (!s) return { ok: true, session: null, state: 'none' };
  if (s.state === 'confirmed') return { ok: true, session: publicSession(s), state: 'confirmed' };
  if (s.state === 'starting') return { ok: true, session: publicSession(s), state: 'starting' };
  if (s.state === 'error') return { ok: true, session: publicSession(s), state: 'error' };

  const t = await safeGetTab(s.tabId);
  if (!t) {
    const next = await saveSession(platform, { state: 'dead', message: '登录页面已被关闭，请重新发起扫码登录。' });
    return { ok: true, session: publicSession(next), state: 'dead' };
  }

  if (platform === 'chaoxing') {
    // 扫码确认后登录页会跳走：视为登录成功，立刻关窗口，登录态交给随后的同步校验
    if (!/passport2?\.chaoxing\.com/.test(t.url || '')) {
      const next = await saveSession(platform, { state: 'confirmed', message: '扫码登录成功' });
      await closeHiddenWindow({ windowId: s.windowId, tabId: s.tabId });
      return { ok: true, session: publicSession(next), state: 'confirmed' };
    }
    const res = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginPollAuthStatus, args: [s.uuid, s.enc] });
    const st = res && res[0] && res[0].result;
    if (!st) return { ok: true, session: publicSession(s), state: s.state };
    if (st.status) {
      const next = await saveSession(platform, { state: 'confirmed', message: '扫码登录成功', nickname: st.nickname });
      await closeHiddenWindow({ windowId: s.windowId, tabId: s.tabId });
      return { ok: true, session: publicSession(next), state: 'confirmed' };
    }
    if (st.type === 4) {
      const next = await saveSession(platform, { state: 'scanned', nickname: st.nickname, message: '已扫码，请在手机上确认登录' });
      return { ok: true, session: publicSession(next), state: 'scanned' };
    }
    if (st.type === 2) {
      // 二维码失效 → 续期
      const rf = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginRefreshQr });
      const fresh = rf && rf[0] && rf[0].result;
      if (fresh) {
        const qrRes = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginFetchQrImage, args: [fresh.uuid, QR_FID] });
        const image = qrRes && qrRes[0] && qrRes[0].result;
        const next = await saveSession(platform, { state: 'waiting', uuid: fresh.uuid, enc: fresh.enc, image: image || s.image, message: '二维码已刷新，请重新扫码' });
        return { ok: true, session: publicSession(next), state: 'waiting' };
      }
      const next = await saveSession(platform, { state: 'expired', message: '二维码已失效，请点击「刷新二维码」' });
      return { ok: true, session: publicSession(next), state: 'expired' };
    }
    if (st.type === 6 || st.type === 7) {
      const next = await saveSession(platform, { state: 'waiting', message: st.mes || '扫码被取消，请重新扫码' });
      return { ok: true, session: publicSession(next), state: 'waiting' };
    }
    return { ok: true, session: publicSession(s), state: s.state };
  }

  // 雨课堂：课程接口探测登录态；二维码到期则刷新页面重取
  const chk = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginCheckYuketangLoggedIn });
  const st = chk && chk[0] && chk[0].result;
  if (st && st.ok) {
    const next = await saveSession(platform, { state: 'confirmed', message: '雨课堂登录成功' });
    await closeHiddenWindow({ windowId: s.windowId, tabId: s.tabId });
    return { ok: true, session: publicSession(next), state: 'confirmed' };
  }
  if (s.expiresAt && Date.now() > s.expiresAt) {
    try { await chrome.tabs.reload(s.tabId); } catch (e) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 2500));
    const qr = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginExtractYuketangQr });
    const v = qr && qr[0] && qr[0].result;
    const next = await saveSession(platform, { image: (v && v.image) || s.image, expiresAt: Date.now() + 4 * 60 * 1000, message: '二维码已刷新，请重新扫码' });
    return { ok: true, session: publicSession(next), state: 'waiting' };
  }
  const qr = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginExtractYuketangQr });
  const v = qr && qr[0] && qr[0].result;
  if (v && v.image && v.image !== s.image) {
    const next = await saveSession(platform, { image: v.image });
    return { ok: true, session: publicSession(next), state: s.state };
  }
  return { ok: true, session: publicSession(s), state: s.state };
}

export async function refreshLoginQr(platform) {
  const sessions = await readSessions();
  const s = sessions[platform];
  if (!s) return { ok: false, message: '登录会话不存在，请重新发起' };
  const t = await safeGetTab(s.tabId);
  if (!t) return { ok: false, message: '登录页面已被关闭，请重新发起' };

  if (platform === 'yuketang') {
    try { await chrome.tabs.reload(s.tabId); } catch (e) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 2500));
    const qr = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginExtractYuketangQr });
    const v = qr && qr[0] && qr[0].result;
    if (!v || !v.image) return { ok: false, message: '二维码获取失败' };
    const next = await saveSession(platform, { image: v.image, expiresAt: Date.now() + 4 * 60 * 1000, state: 'waiting', message: '二维码已刷新，请重新扫码' });
    return { ok: true, session: publicSession(next) };
  }

  const rf = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginRefreshQr });
  const fresh = rf && rf[0] && rf[0].result;
  if (!fresh) return { ok: false, message: '二维码续期失败' };
  const qrRes = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: loginFetchQrImage, args: [fresh.uuid, QR_FID] });
  const image = qrRes && qrRes[0] && qrRes[0].result;
  if (!image) return { ok: false, message: '二维码图片获取失败' };
  const next = await saveSession(platform, { state: 'waiting', uuid: fresh.uuid, enc: fresh.enc, image, message: '二维码已刷新，请重新扫码' });
  return { ok: true, session: publicSession(next) };
}

export async function stopLogin(platform) {
  const sessions = await readSessions();
  const s = sessions[platform];
  if (s) {
    await closeHiddenWindow({ windowId: s.windowId, tabId: s.tabId });
    delete sessions[platform];
    await writeSessions(sessions);
  }
  return { ok: true };
}

/** 浏览器启动时清理上次残留的登录窗口，避免留下看不见的 minimized 窗口 */
export async function cleanupLoginWindows() {
  const sessions = await readSessions();
  for (const platform of Object.keys(sessions)) {
    const s = sessions[platform];
    await closeHiddenWindow({ windowId: s.windowId, tabId: s.tabId });
    delete sessions[platform];
  }
  await writeSessions({});
  return { ok: true };
}