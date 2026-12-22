// 超星学习通页面内采集脚本 + 后台标签页调度
// 注意：cxReadBaseInfo / cxReadCourseList / cxReadCourseMeta / cxClickTab / cxExtractFrame
// 会被 chrome.scripting.executeScript 序列化注入页面 MAIN world（或 allFrames），必须完全自包含。
import { openHiddenWindow, closeHiddenWindow } from '../lib/hidden.js';

export function cxReadBaseInfo() {
  const nameEl = document.querySelector('p.user-name, .user-name');
  const schoolEl = document.querySelector('#siteName');
  let interactionUrl = null;
  const html = document.documentElement.innerHTML || '';
  const m = html.match(/https?:\/\/mooc2-ans\.chaoxing\.com\/visit\/interaction\?s=[A-Za-z0-9]+/);
  if (m) {
    interactionUrl = m[0].replace(/&amp;/g, '&');
  } else {
    for (const el of document.querySelectorAll('[onclick]')) {
      const mm = (el.getAttribute('onclick') || '').match(/https?:\/\/mooc2-ans\.chaoxing\.com\/visit\/interaction\?s=[A-Za-z0-9]+/);
      if (mm) {
        interactionUrl = mm[0];
        break;
      }
    }
  }
  return {
    url: location.href,
    name: nameEl ? (nameEl.textContent || '').trim() : '',
    schoolName: schoolEl ? (schoolEl.textContent || '').trim().replace(/[（(]学生[）)]\s*$/, '').trim() : '',
    interactionUrl,
  };
}

export function cxReadCourseList() {
  const container = document.querySelector('#stuNormalCourseListDiv') || document.querySelector('.course-list') || document.querySelector('#courseList');
  const ready = !!container;
  const courses = [];
  for (const card of Array.from(document.querySelectorAll('.course.learnCourse, #stuNormalCourseListDiv .course'))) {
    const a = card.querySelector('a[href*="stucoursemiddle"]');
    if (!a) continue;
    const val = (sel) => {
      const el = card.querySelector(sel);
      return el ? String(el.value || '').trim() : '';
    };
    const nameEl = card.querySelector('.course-name');
    const name = (nameEl ? nameEl.getAttribute('title') || nameEl.textContent || '' : a.textContent || '').trim();
    const teacherEl =
      card.querySelector('.course-info p.color3') ||
      Array.from(card.querySelectorAll('.course-info p')).reverse().find((p) => (p.getAttribute('title') || p.textContent || '').trim());
    const teacher = teacherEl ? (teacherEl.getAttribute('title') || teacherEl.textContent || '').trim() : '';
    const progText = ((card.querySelector('.btm-cover .l-txt') || {}).textContent || '').trim();
    const pm = progText.match(/(\d+)\s*\/\s*(\d+)/);
    courses.push({
      href: a.href,
      courseId: val('input.courseId') || String(card.id || '').replace(/^c_/, ''),
      clazzid: val('input.clazzId'),
      cpi: val('input.curPersonId') || val('input.cpi'),
      name,
      teacher,
      taskPoints: pm ? `${pm[1]}/${pm[2]}` : progText,
      taskDone: pm ? Number(pm[1]) : null,
      taskTotal: pm ? Number(pm[2]) : null,
      progressText: ((card.querySelector('.btm-cover .bar-tip') || {}).textContent || '').trim(),
    });
  }
  return { ready, url: location.href, courses };
}

export function cxReadCourseMeta() {
  const val = (id) => {
    const el = document.querySelector('#' + id);
    return el ? String(el.value || '').trim() : '';
  };
  const tabs = Array.from(document.querySelectorAll('a[title]'))
    .map((a) => String(a.getAttribute('title') || '').trim())
    .filter((t) => ['任务', '章节', '讨论', '作业', '考试'].includes(t));
  return {
    ready: tabs.length > 0,
    url: location.href,
    title: document.title || '',
    courseId: val('courseid') || val('courseId'),
    clazzid: val('clazzid') || val('classId'),
    cpi: val('cpi'),
    fid: val('fid'),
    bbsid: val('bbsid'),
    userId: val('userId'),
    openc: val('openc'),
    tabs,
  };
}

export function cxClickTab(title) {
  const anchors = Array.from(document.querySelectorAll('a[title]'));
  const target = anchors.find((a) => String(a.getAttribute('title') || '').trim() === title);
  if (!target) return { ok: false, message: `未找到标签「${title}」` };
  target.click();
  return { ok: true };
}

export async function cxExtractFrame(ctx) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const want = ctx && ctx.want;
  const href = location.href;
  const host = location.hostname;
  const path = location.pathname;
  const matches =
    (want === 'chapters' && /(^|\.)mooc2-ans\.chaoxing\.com$/.test(host) && path.includes('/mycourse/studentcourse')) ||
    (want === 'discussion' && /(^|\.)groupweb\.chaoxing\.com$/.test(host)) ||
    (want === 'works' && /(^|\.)mooc1\.chaoxing\.com$/.test(host) && path.includes('/mooc2/work/list')) ||
    (want === 'exam' && /(^|\.)mooc1\.chaoxing\.com$/.test(host) && path.includes('/exam-list')) ||
    (want === 'tasks' && /(^|\.)mobilelearn\.chaoxing\.com$/.test(host) && path.includes('stuActiveList'));
  if (!matches) return { kind: null, url: href };

  if (document.readyState === 'loading') {
    await Promise.race([
      new Promise((resolve) => window.addEventListener('load', resolve, { once: true })),
      sleep(3000),
    ]);
  }
  if (document.readyState === 'loading') return { kind: want, ready: false };
  if (!document.body) return { kind: want, ready: false };

  // ------------------------------------------------------------------ 章节
  if (want === 'chapters') {
    // 等待目录渲染完成（最多约 3 秒）
    for (let i = 0; i < 12 && !document.querySelector('.chapter_unit'); i++) {
      await sleep(250);
    }
    const units = [];
    for (const unit of Array.from(document.querySelectorAll('.chapter_unit'))) {
      const headNameEl = unit.querySelector('.chapter_item:not([id^="cur"]) .catalog_name');
      const numEl = unit.querySelector('.chapter_item:not([id^="cur"]) .catalog_num');
      let unitName = (headNameEl ? headNameEl.textContent : '').replace(/\s+/g, ' ').trim();
      const numText = (numEl ? numEl.textContent : '').replace(/\s+/g, ' ').trim();
      if (numText && unitName && !unitName.startsWith(numText)) unitName = `${numText} ${unitName}`;
      if (!unitName) unitName = '未命名章节';
      const sections = [];
      for (const it of Array.from(unit.querySelectorAll('.chapter_item[id^="cur"]'))) {
        const id = String(it.id || '').replace(/^cur/, '');
        const catalogName = (it.querySelector('.catalog_name') ? it.querySelector('.catalog_name').textContent : '').replace(/\s+/g, ' ').trim();
        const title = catalogName || String(it.getAttribute('title') || '').trim() || `章节 ${id}`;
        const stateEl = it.querySelector('.catalog_state');
        const stateCls = stateEl ? String(stateEl.className || '') : '';
        const stateTip = (stateEl ? stateEl.textContent : '').replace(/\s+/g, ' ').trim();
        const completed = /icon_yiwanc/.test(stateCls) || /已完成/.test(stateTip);
        sections.push({
          id,
          title,
          completed,
          status: completed ? 'done' : 'undone',
          statusLabel: stateTip || (completed ? '已完成' : '未完成'),
        });
      }
      if (sections.length) units.push({ name: unitName, sections });
    }
    const head = (document.querySelector('.xs_head_name') ? document.querySelector('.xs_head_name').textContent : '').replace(/\s+/g, ' ').trim();
    const m = head.match(/(\d+)\s*\/\s*(\d+)/);
    return {
      kind: 'chapters',
      ready: true,
      data: {
        chapters: units,
        taskPoints: head,
        pointsDone: m ? Number(m[1]) : null,
        pointsTotal: m ? Number(m[2]) : null,
        pageTitle: document.title || '',
      },
    };
  }

  // ------------------------------------------------------------------ 讨论
  if (want === 'discussion') {
    const q = new URLSearchParams(location.search);
    const bbsid = q.get('bbsid') || (ctx && ctx.bbsid) || '';
    const courseId = q.get('courseid') || (ctx && ctx.courseId) || '';
    const clazzid = q.get('clazzid') || (ctx && ctx.clazzid) || '';
    if (!bbsid || !courseId || !clazzid) throw new Error('讨论区缺少 bbsid / courseId / clazzid 参数');
    const formHeaders = {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
    };
    const body = `tags=classId${clazzid}&courseId=${courseId}`;

    const rawTopics = [];
    for (let page = 1; page <= 10; page++) {
      const url = `https://groupweb.chaoxing.com/course/topic/${bbsid}/getTopicList?folder_uuid=&page=${page}&pageSize=50&kw=&courseId=${courseId}&isSetTop=&selectedStartTime=&selectedEndTime=&selectedType=0&learnSilverStartTime=&learnSilverEndTime=&lastAuxValue=`;
      const res = await fetch(url, { method: 'POST', credentials: 'include', headers: formHeaders, body });
      const text = await res.text();
      let j;
      try {
        j = JSON.parse(text);
      } catch (e) {
        throw new Error(`讨论列表返回非 JSON（HTTP ${res.status}）`);
      }
      if (j && j.status === false) throw new Error(j.msg || '没有权限读取讨论列表');
      const ds = j && Array.isArray(j.datas) ? j.datas : [];
      rawTopics.push(...ds);
      if (ds.length < 50) break;
    }
    // 置顶话题（与普通列表去重）
    try {
      const res = await fetch(
        `https://groupweb.chaoxing.com/course/topic/${bbsid}/getTopTopicList?folder_uuid=&courseId=${courseId}&isSetTop=&learnSilverStartTime=&learnSilverEndTime=`,
        { method: 'POST', credentials: 'include', headers: formHeaders, body }
      );
      const j = await res.json();
      if (j && Array.isArray(j.datas) && j.datas.length) rawTopics.unshift(...j.datas);
    } catch (e) {
      /* 置顶接口失败不阻塞 */
    }
    const seen = new Set();
    const topics = [];
    for (const t of rawTopics) {
      if (!t || t.id == null) continue;
      const key = String(t.id);
      if (seen.has(key)) continue;
      seen.add(key);
      topics.push(t);
    }

    // 我回复的
    const mrRes = await fetch(`https://groupweb.chaoxing.com/course/topic/${bbsid}/getMyReplyList?lastValue=null`, { credentials: 'include' });
    const mrText = await mrRes.text();
    let mrJ;
    try {
      mrJ = JSON.parse(mrText);
    } catch (e) {
      throw new Error('我的回复返回非 JSON');
    }
    if (mrJ && mrJ.status === false) throw new Error(mrJ.msg || '读取我的回复失败');
    const myReplies = mrJ && Array.isArray(mrJ.datas) ? mrJ.datas : [];
    const replyByTopic = new Map();
    const replyCountByTopic = new Map();
    for (const r of myReplies) {
      if (!r) continue;
      const tid = r.topic && r.topic.topicId != null ? r.topic.topicId : r.topicId;
      if (tid == null) continue;
      const k = String(tid);
      if (!replyByTopic.has(k)) replyByTopic.set(k, r);
      replyCountByTopic.set(k, (replyCountByTopic.get(k) || 0) + 1);
    }

    const decodeHtml = (s) => {
      const ta = document.createElement('textarea');
      ta.innerHTML = s == null ? '' : String(s);
      return ta.value;
    };
    const strip = (s) => {
      const d = document.createElement('div');
      d.innerHTML = s == null ? '' : String(s);
      return (d.textContent || '').replace(/\s+/g, ' ').trim();
    };
    const parseAttachmentNames = (raw) => {
      if (!raw) return [];
      let arr = raw;
      if (typeof raw === 'string') {
        try {
          arr = JSON.parse(raw);
        } catch (e) {
          return [];
        }
      }
      if (!Array.isArray(arr)) return [];
      return arr
        .map((item) => {
          if (!item) return '';
          const disk = item.att_clouddisk || item.clouddisk || {};
          return disk.name || item.name || item.fileName || (item.attachment && item.attachment.name) || '';
        })
        .filter(Boolean);
    };

    const teacherName = String((ctx && ctx.teacher) || '').trim();
    const fid = String((ctx && ctx.fid) || '').trim();
    const isTeacherTopic = (t) => {
      if (teacherName) return String(t.createrName || '').trim() === teacherName;
      if (fid && t.createrFid != null) return String(t.createrFid) !== fid;
      return false;
    };

    const discussions = topics.map((t) => {
      const k = String(t.id);
      const r = replyByTopic.get(k);
      let myReply = null;
      if (r) {
        const atts = parseAttachmentNames(r.replyAttachment);
        const text = decodeHtml(r.replyCon || '').trim();
        myReply = {
          replyId: r.replyId != null ? r.replyId : null,
          text: text.length > 600 ? text.slice(0, 600) + '…' : text,
          timeMs: r.replyCreate_time || null,
          hasAttachment: atts.length > 0,
          attachments: atts.slice(0, 5),
        };
      }
      const title = decodeHtml(t.title || '').trim();
      return {
        id: k,
        topicId: t.id,
        uuid: t.uuid || '',
        title: title || '（无标题话题）',
        author: t.createrName || '',
        isTeacherTopic: isTeacherTopic(t),
        createTimeMs: t.create_time || null,
        replyCount: Number(t.reply_count != null ? t.reply_count : t.s_replycount) || 0,
        contentSnippet: strip(t.content || '').slice(0, 200),
        iReplied: !!myReply,
        myReply,
        myReplyCount: replyCountByTopic.get(k) || 0,
        url: (ctx && ctx.courseUrl) || '',
      };
    });
    discussions.sort((a, b) => (b.createTimeMs || 0) - (a.createTimeMs || 0));
    return { kind: 'discussion', ready: true, data: { discussions } };
  }

  // ------------------------------------------------------------------ 作业
  if (want === 'works') {
    const nowRef = Date.now();
    const toMs = (mdhm) => {
      const m = String(mdhm || '').match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
      if (!m) return null;
      const now = new Date(nowRef);
      const mk = (y) => Date.UTC(y, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), 0, 0) - 8 * 3600000;
      let ms = mk(now.getUTCFullYear());
      if (ms > nowRef + 60 * 86400000) ms = mk(now.getUTCFullYear() - 1);
      else if (ms < nowRef - 180 * 86400000) ms = mk(now.getUTCFullYear() + 1);
      return ms;
    };
    const classifyStatus = (statusText, answerId) => {
      const s = String(statusText || '').trim();
      if (/已完成|已批阅|已批改/.test(s)) return { submitted: true, statusKey: 'completed', statusLabel: s || '已完成' };
      if (/待批阅|已提交|待批改/.test(s)) return { submitted: true, statusKey: 'pending_review', statusLabel: s || '待批阅' };
      if (/未提交|未交|待提交|未完成|未开始|待完成/.test(s)) return { submitted: false, statusKey: 'unsubmitted', statusLabel: s || '未提交' };
      const submitted = !!answerId;
      return { submitted, statusKey: submitted ? 'pending_review' : 'unsubmitted', statusLabel: s || (submitted ? '已提交' : '未提交') };
    };

    const items = Array.from(document.querySelectorAll('.bottomList ul li')).filter((li) => li.getAttribute('data'));
    const works = [];
    for (const li of items) {
      const rawData = li.getAttribute('data') || '';
      let abs = rawData;
      try {
        abs = new URL(rawData, location.origin).href;
      } catch (e) {
        /* keep raw */
      }
      let u = null;
      try {
        u = new URL(abs);
      } catch (e) {
        /* ignore */
      }
      const workId = u ? Number(u.searchParams.get('workId')) || null : null;
      const answerId = u && u.searchParams.get('answerId') ? Number(u.searchParams.get('answerId')) : null;
      const enc = u ? u.searchParams.get('enc') || '' : '';
      const title = ((li.querySelector('p.overHidden2') || {}).textContent || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
      const statusText = ((li.querySelector('p.status') || {}).textContent || '').trim();
      const st = classifyStatus(statusText, answerId);
      const work = {
        id: workId != null ? String(workId) : abs,
        workId,
        answerId,
        enc,
        title,
        statusLabel: st.statusLabel,
        statusKey: st.statusKey,
        submitted: st.submitted,
        answerWindow: null,
        answerStartMs: null,
        answerEndMs: null,
        deadlineMs: null,
        submittedAtText: null,
        submittedAtMs: null,
        fullScore: null,
        questionCount: null,
        url: abs,
      };
      if (abs) {
        try {
          const res = await fetch(abs, { credentials: 'include' });
          const html = await res.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
          const bodyEl = doc.body;
          const bodyText = clean(bodyEl ? bodyEl.innerText || bodyEl.textContent : '');
          const rightEl = doc.querySelector('.rightBord');
          const rightText = clean(rightEl ? rightEl.textContent : '');
          const winMatch =
            rightText.match(/(\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})\s*至\s*(\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})/) ||
            bodyText.match(/作答时间[:：]?\s*(\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})\s*至\s*(\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2})/);
          const qMatch = bodyText.match(/题量[:：]\s*(\d+)/);
          const fullMatch = bodyText.match(/满分[:：]\s*(\d+(?:\.\d+)?)/);
          const subMatch = bodyText.match(/提交时间[:：]\s*(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/);
          const titleEl = doc.querySelector('.mark_title');
          const pageTitle = clean(titleEl ? titleEl.textContent : '');
          if (!work.title && pageTitle) work.title = pageTitle;
          if (qMatch) work.questionCount = Number(qMatch[1]);
          if (fullMatch) work.fullScore = Number(fullMatch[1]);
          if (winMatch) {
            work.answerStartMs = toMs(`${winMatch[1]} ${winMatch[2]}`);
            work.answerEndMs = toMs(`${winMatch[3]} ${winMatch[4]}`);
            work.deadlineMs = work.answerEndMs;
            work.answerWindow = `${winMatch[1]} ${winMatch[2]} 至 ${winMatch[3]} ${winMatch[4]}`;
          }
          if (subMatch) {
            work.submittedAtText = subMatch[1];
            work.submittedAtMs = toMs(subMatch[1]);
          }
          if (/提交成功/.test(bodyText) && !work.submitted) {
            work.submitted = true;
            if (work.statusKey === 'unsubmitted') {
              work.statusKey = 'pending_review';
              work.statusLabel = '已提交';
            }
          }
        } catch (e) {
          work.detailError = e && e.message ? e.message : String(e);
        }
      }
      works.push(work);
      await sleep(25);
    }
    const h2 = document.querySelector('.top-back h2, .top-back .className, .class-name');
    const className = (h2 ? h2.textContent : (document.body.innerText || '').split('\n')[0] || '').trim();
    const progEl = document.querySelector('.work-progress-box span:last-child');
    const progressText = (progEl ? progEl.textContent : '').trim();
    return { kind: 'works', ready: true, data: { works, className, progressText } };
  }

  // ------------------------------------------------------------------ 考试
  if (want === 'exam') {
    const text = (document.body.innerText || '').trim();
    const flat = text.replace(/\s+/g, ' ').trim();
    const empty = /暂无考试/.test(flat);
    let items = [];
    if (!empty) {
      items = Array.from(document.querySelectorAll('li'))
        .map((li) => {
          const a = li.querySelector('a[href]');
          const titleEl = li.querySelector('.title, .exam-title, h3, h4, p');
          const title = (titleEl ? titleEl.textContent : li.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          if (!title) return null;
          return {
            title,
            url: a ? a.href : '',
            rawText: (li.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
          };
        })
        .filter(Boolean)
        .slice(0, 30);
    }
    return { kind: 'exam', ready: true, data: { isEmpty: empty || items.length === 0, text: flat.slice(0, 400), items } };
  }

  // ------------------------------------------------------------------ 任务（课堂活动）
  if (want === 'tasks') {
    const q = new URLSearchParams(location.search);
    const fid = q.get('fid') || (ctx && ctx.fid) || '';
    const courseId = q.get('courseid') || (ctx && ctx.courseId) || '';
    const classId = q.get('clazzid') || (ctx && ctx.clazzid) || '';
    let activeList = [];
    try {
      const res = await fetch(
        `https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist?fid=${encodeURIComponent(fid)}&courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&showNotStartedActive=0&_=${Date.now()}`,
        { credentials: 'include' }
      );
      const j = await res.json();
      if (j && j.data && Array.isArray(j.data.activeList)) activeList = j.data.activeList;
    } catch (e) {
      /* 接口失败时退回 DOM 判断 */
    }
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
    const items = activeList.slice(0, 50).map((a) => ({
      id: a && a.id != null ? a.id : a && a.activeId != null ? a.activeId : null,
      title: String((a && (a.name || a.title || a.activeName || a.activeTitle)) || '课堂活动').trim(),
      rawType: a && (a.activeType != null ? a.activeType : a.type != null ? a.type : null),
    }));
    const isEmpty = /暂无任务/.test(text) || activeList.length === 0;
    return { kind: 'tasks', ready: true, data: { isEmpty, text: text.slice(0, 300), activeCount: activeList.length, items } };
  }

  return { kind: null, url: href };
}

// ---------------------------------------------------------------------------
// 后台调度：打开学习通并依次点击各 tab，在对应 iframe 内采集
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    return null;
  }
}

async function execMain(tabId, func, args) {
  try {
    return await chrome.scripting.executeScript({
      target: { tabId },
      func,
      args: args || [],
      world: 'MAIN',
    });
  } catch (e) {
    return null;
  }
}

async function waitForTab(tabId, check, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await safeGetTab(tabId);
    if (!t) throw new Error('学习通标签页被意外关闭');
    const u = t.url || '';
    if (/passport2?\.chaoxing\.com|\/login/i.test(u)) {
      const err = new Error('学习通登录已失效');
      err.code = 'LOGIN_REQUIRED';
      throw err;
    }
    if (t.status === 'complete' && check(t, u)) return t;
    await sleep(300);
  }
  throw new Error('学习通页面加载超时');
}

async function extractFrame(tabId, ctx, timeoutMs = 25000) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    let results = null;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: cxExtractFrame,
        args: [ctx],
        world: 'MAIN',
      });
    } catch (e) {
      lastError = e;
    }
    if (Array.isArray(results)) {
      for (const r of results) {
        const v = r && r.result;
        if (v && v.kind === ctx.want && v.ready && v.data) return v.data;
      }
    }
    await sleep(400);
  }
  throw new Error(`读取学习通页面超时（${ctx.want}）` + (lastError ? '：' + (lastError.message || lastError) : ''));
}

export async function collectChaoxing() {
  let hidden = null;
  try {
    hidden = await openHiddenWindow('https://i.chaoxing.com/base');
    const tabId = hidden.tabId;
    if (tabId == null) throw new Error('学习通采集窗口创建失败');

    // 1) 等待个人空间加载 / 检测登录
    const start = Date.now();
    let current = null;
    while (Date.now() - start < 30000) {
      const t = await safeGetTab(tabId);
      if (!t) throw new Error('学习通采集窗口被意外关闭');
      const u = t.url || '';
      if (/passport2?\.chaoxing\.com|\/login/i.test(u)) {
        return { ok: false, errorType: 'login_required', message: '学习通需要登录，请先在浏览器打开 https://i.chaoxing.com 完成登录。' };
      }
      if (t.status === 'complete' && /i\.chaoxing\.com/i.test(u)) {
        current = t;
        break;
      }
      await sleep(300);
    }
    if (!current) throw new Error('学习通个人空间加载超时');
    await sleep(500);

    // 2) 从页面 DOM 中取昵称 / 学校 / 课程入口
    let baseInfo = null;
    for (let i = 0; i < 25; i++) {
      const res = await execMain(tabId, cxReadBaseInfo, []);
      const v = res && res[0] && res[0].result;
      if (v) {
        baseInfo = v;
        if (v.interactionUrl) break;
      }
      await sleep(400);
    }
    if (!baseInfo || !baseInfo.interactionUrl) {
      return { ok: false, errorType: 'login_required', message: '未找到学习通课程入口，请确认已登录学习通后重试。' };
    }

    // 3) 进入「我学的课」列表页
    await chrome.tabs.update(tabId, { url: baseInfo.interactionUrl });
    await waitForTab(tabId, (t, u) => /\/visit\/interaction/.test(u), 30000);
    await sleep(500);

    let courseList = [];
    let listReady = false;
    for (let i = 0; i < 25; i++) {
      const res = await execMain(tabId, cxReadCourseList, []);
      const v = res && res[0] && res[0].result;
      if (v && v.ready) {
        courseList = v.courses || [];
        listReady = true;
        break;
      }
      await sleep(400);
    }
    if (!listReady) throw new Error('学习通课程列表加载超时');

    const account = {
      uid: null,
      fid: null,
      name: baseInfo.name || '',
      schoolName: baseInfo.schoolName || '',
    };
    if (!courseList.length) {
      return { ok: true, data: { account, courses: [], warnings: [], collectedAt: Date.now() } };
    }

    const courses = [];
    const warnings = [];

    for (const ci of courseList) {
      // 打开课程主页
      await chrome.tabs.update(tabId, { url: ci.href });
      await waitForTab(tabId, (t, u) => /\/mycourse\/stu/.test(u), 30000);

      let meta = null;
      for (let i = 0; i < 30; i++) {
        const res = await execMain(tabId, cxReadCourseMeta, []);
        const v = res && res[0] && res[0].result;
        if (v && v.ready) {
          meta = v;
          break;
        }
        await sleep(400);
      }
      if (!meta) throw new Error(`学习通课程页面加载异常：${ci.name}`);

      if (meta.userId) account.uid = Number(meta.userId) || meta.userId;
      if (meta.fid) account.fid = meta.fid;

      const courseIdStr = String(meta.courseId || ci.courseId || '');
      const clazzidStr = String(meta.clazzid || ci.clazzid || '');
      const cpiStr = String(meta.cpi || ci.cpi || '');
      const course = {
        id: `cx-${courseIdStr}`,
        platform: 'chaoxing',
        courseId: Number(courseIdStr) || courseIdStr,
        clazzid: Number(clazzidStr) || clazzidStr,
        cpi: Number(cpiStr) || cpiStr,
        bbsid: meta.bbsid || '',
        name: ci.name || meta.title || '学习通课程',
        teacher: ci.teacher || '',
        className: '',
        fid: meta.fid || '',
        url: meta.url || '',
        taskPoints: ci.taskPoints || '',
        pointsDone: ci.taskDone != null ? ci.taskDone : null,
        pointsTotal: ci.taskTotal != null ? ci.taskTotal : null,
        taskProgress: ci.progressText ? parseFloat(ci.progressText) || null : null,
        chapters: [],
        works: [],
        discussions: [],
        exams: [],
        tasks: [],
        examStatus: 'unknown',
        examText: '',
        taskStatus: 'unknown',
        taskText: '',
      };
      const baseCtx = {
        courseId: courseIdStr,
        clazzid: clazzidStr,
        cpi: cpiStr,
        fid: meta.fid || '',
        bbsid: meta.bbsid || '',
        teacher: ci.teacher || '',
        courseUrl: meta.url || '',
      };

      const runTab = async (title, want) => {
        const cRes = await execMain(tabId, cxClickTab, [title]);
        const cv = cRes && cRes[0] && cRes[0].result;
        if (!cv || !cv.ok) throw new Error((cv && cv.message) || `点击「${title}」失败`);
        return await extractFrame(tabId, { ...baseCtx, want });
      };

      // 章节
      try {
        const d = await runTab('章节', 'chapters');
        course.chapters = d.chapters || [];
        if (d.taskPoints) course.taskPoints = (String(d.taskPoints).match(/\d+\s*\/\s*\d+/) || [d.taskPoints])[0].replace(/\s+/g, '');
        if (d.pointsDone != null) course.pointsDone = d.pointsDone;
        if (d.pointsTotal != null) course.pointsTotal = d.pointsTotal;
      } catch (e) {
        course.chaptersError = e.message || String(e);
        warnings.push(`${course.name} 章节：${course.chaptersError}`);
      }
      // 讨论
      try {
        const d = await runTab('讨论', 'discussion');
        course.discussions = d.discussions || [];
      } catch (e) {
        course.discussionsError = e.message || String(e);
        warnings.push(`${course.name} 讨论：${course.discussionsError}`);
      }
      // 作业
      try {
        const d = await runTab('作业', 'works');
        course.works = d.works || [];
        if (d.className) course.className = d.className;
        if (d.progressText) course.workProgressText = d.progressText;
      } catch (e) {
        course.worksError = e.message || String(e);
        warnings.push(`${course.name} 作业：${course.worksError}`);
      }
      // 考试
      try {
        const d = await runTab('考试', 'exam');
        course.exams = d.items || [];
        course.examText = d.text || '';
        course.examStatus = d.isEmpty && !(d.items || []).length ? 'none' : (d.items || []).length ? 'some' : 'unknown';
      } catch (e) {
        course.examError = e.message || String(e);
        warnings.push(`${course.name} 考试：${course.examError}`);
      }
      // 任务
      try {
        const d = await runTab('任务', 'tasks');
        course.tasks = d.items || [];
        course.taskText = d.text || '';
        course.taskStatus = d.isEmpty ? 'none' : 'some';
      } catch (e) {
        course.tasksError = e.message || String(e);
        warnings.push(`${course.name} 任务：${course.tasksError}`);
      }

      courses.push(course);
    }

    return { ok: true, data: { account, courses, warnings, collectedAt: Date.now() } };
  } catch (e) {
    if (e && e.code === 'LOGIN_REQUIRED') {
      return { ok: false, errorType: 'login_required', message: '学习通登录已失效，请先在浏览器中打开 https://i.chaoxing.com 并登录。' };
    }
    return { ok: false, errorType: 'exception', message: '学习通同步失败：' + (e && e.message ? e.message : String(e)) };
  } finally {
    await closeHiddenWindow(hidden);
  }
}
