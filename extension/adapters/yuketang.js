// 雨课堂（www.yuketang.cn）页面内采集脚本
// 注意：导出函数会被 chrome.scripting.executeScript 序列化后注入页面 MAIN world 执行，
// 因此函数体内不能引用任何外部变量 / import / 闭包，必须完全自包含。
import { openHiddenWindow, closeHiddenWindow, safeGetTab } from '../lib/hidden.js';

export async function collectYuketangInPage() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isNaN(n) ? null : n;
  };
  const stripHtml = (html) => {
    const d = document.createElement('div');
    d.innerHTML = html || '';
    return (d.textContent || '').replace(/\s+/g, ' ').trim();
  };
  const loginError = (message) => {
    const err = new Error(message || '雨课堂登录状态已失效，请先在浏览器中打开 https://www.yuketang.cn 并登录。');
    err.loginRequired = true;
    err.code = 'LOGIN_REQUIRED';
    err.errorType = 'login_required';
    return err;
  };
  // 请求仍然串行（都 await 完再发下一个），只做很轻的批量节流，避免页面注入脚本长时间不返回
  let requestCount = 0;
  const paceRequests = async () => {
    requestCount += 1;
    if (requestCount % 8 === 0) await sleep(20);
  };
  const fetchJson = async (url, headers) => {
    const opts = { credentials: 'include', headers: headers || {} };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(25000);
    const res = await fetch(url, opts);
    const finalUrl = String(res.url || '');
    if (res.status === 401 || res.status === 403 || /\bpassport|login/i.test(finalUrl)) {
      throw loginError(`雨课堂登录状态已失效（HTTP ${res.status}）`);
    }
    if (!res.ok) {
      let snippet = '';
      try {
        snippet = (await res.text()).slice(0, 80).replace(/\s+/g, ' ');
      } catch (e) {
        /* ignore */
      }
      const err = new Error(`接口请求失败（HTTP ${res.status}）${snippet ? '：' + snippet : ''}`);
      err.status = res.status;
      throw err;
    }
    const text = await res.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      // 登录失效时接口可能 302 到登录页并以 200 返回 HTML，需要识别成登录失效而不是普通解析失败
      if (/\bpassport|login/i.test(finalUrl) || /登录|passport|login/i.test(text.slice(0, 3000))) {
        throw loginError('雨课堂登录状态已失效（接口返回登录页）');
      }
      throw new Error(`接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 80).replace(/\s+/g, ' ')}`);
    }
    await paceRequests();
    return j;
  };

  const DEFAULT_DEADLINE_MS = 1801411199000;
  const TYPE_LABEL = { 0: '视频', 5: '考核', 6: '作业', 7: '练习/试卷', 8: '课堂', 9: '考试/练习' };

  function classifyLeaf(leaf, val) {
    const type = Number(leaf.leaf_type);
    const base = {
      id: leaf.id,
      leafinfoId: leaf.leafinfo_id,
      name: String(leaf.name || '未命名内容').replace(/[\u200b-\u200d\ufeff]/g, '').trim(),
      type,
      typeLabel: TYPE_LABEL[type] || '其他',
      isScore: !!leaf.is_score,
      deadlineMs: leaf.score_deadline || null,
      deadlineIsDefault: Number(leaf.score_deadline) === DEFAULT_DEADLINE_MS,
      completed: false,
      status: 'undone',
      statusLabel: type === 8 ? '未签到' : '未完成',
      score: null,
      scoreText: null,
      schedule: val === undefined ? null : val,
      hasObjectSchedule: false,
    };
    if (val === 1) {
      base.completed = true;
      base.status = 'done';
      base.statusLabel = type === 8 ? '已签到' : '已完成';
      return base;
    }
    if (val === 0 || val == null) return base;
    if (typeof val === 'object') {
      base.hasObjectSchedule = true;
      const total = Number(val.total) || 0;
      const done = Number(val.done) || 0;
      if (Object.prototype.hasOwnProperty.call(val, 'status')) {
        const st = Number(val.status);
        base.score = val.score != null && val.score !== '' ? numOrNull(val.score) : null;
        if (st === 1) {
          base.completed = false;
          base.status = 'not_started';
          base.statusLabel = '未开始';
        } else if (st === 3) {
          base.completed = true;
          base.status = 'submitted_pending';
          base.statusLabel = '待批阅';
          base.scoreText = '--';
        } else if (st === 4) {
          base.completed = true;
          base.status = 'submitted';
          base.statusLabel = '已提交';
          base.scoreText = `${base.score != null ? base.score : 0}+`;
        } else if (st === 5) {
          base.completed = true;
          base.status = 'graded';
          base.statusLabel = '已完成';
          base.scoreText = base.score != null ? String(base.score) : '--';
        } else {
          base.completed = total > 0 && done >= total;
          base.status = base.completed ? 'done' : 'undone';
          base.statusLabel = base.completed ? '已完成' : '未完成';
          base.scoreText = base.score != null ? String(base.score) : null;
        }
        return base;
      }
      base.completed = total > 0 && done >= total;
      base.status = base.completed ? 'practice_done' : 'practice_undone';
      base.statusLabel = base.completed ? '已完成' : done > 0 ? '进行中' : '未完成';
      return base;
    }
    return base;
  }

  try {
    // 1) 当前用户
    const uRes = await fetchJson('/v2/api/web/userinfo', { xtbz: 'ykt' });
    const me = uRes && Array.isArray(uRes.data) ? uRes.data[0] : null;
    if (!me) {
      return { ok: false, errorType: 'login_required', message: '雨课堂登录状态已失效，请先在浏览器中打开 https://www.yuketang.cn 并登录。' };
    }
    const myName = me.name || '';
    const myNumber = me.school_number || '';

    // 2) 我听的课
    const cRes = await fetchJson('/v2/api/web/courses/list?identity=2', { xtbz: 'ykt' });
    const list = cRes && cRes.data && Array.isArray(cRes.data.list) ? cRes.data.list : null;
    if (!list) {
      return { ok: false, errorType: 'login_required', message: '读取雨课堂课程列表失败：' + ((cRes && cRes.errmsg) || '登录状态可能已失效') };
    }

    // 学校 / 平台 id：逐门课程取 item.course.university_id；账号展示取第一个可用数值，空串不能转成 NaN
    const uvOfItem = (item) => {
      const raw = item && item.course ? item.course.university_id : null;
      if (raw === null || raw === undefined) return '';
      return String(raw).trim();
    };
    let baseUv = '';
    let accountUniversityId = null;
    for (const c of list) {
      const rawUv = uvOfItem(c);
      if (!rawUv) continue;
      if (!baseUv) baseUv = rawUv;
      const n = Number(rawUv);
      if (accountUniversityId == null && Number.isFinite(n)) accountUniversityId = n;
      if (accountUniversityId != null) break;
    }
    if (accountUniversityId == null) {
      const meUv = numOrNull(me && me.university_id);
      if (meUv != null) accountUniversityId = meUv;
    }
    if (!baseUv && accountUniversityId != null) baseUv = String(accountUniversityId);
    const headersForUv = (uv) => ({ xtbz: 'ykt', 'university-id': uv || '', 'uv-id': uv || '' });

    let commentUid = null;

    const findCommentUidFromInfo = async (cid, topicId, headers) => {
      try {
        const j = await fetchJson(`/v/discussion/v2/student/comment/info/?classroom_id=${cid}&topic_id=${topicId}`, headers);
        const d = (j && j.data) || {};
        for (const arr of [d.commented, d.have_not_comment, d.await_comment]) {
          if (!Array.isArray(arr)) continue;
          const hit = arr.find(
            (x) =>
              (myNumber && String(x.number) === String(myNumber)) ||
              (!myNumber && myName && x.name === myName)
          );
          if (hit && hit.id != null) return Number(hit.id);
        }
      } catch (e) {
        /* 交叉验证接口失败不阻塞主流程 */
      }
      return null;
    };

    const matchMe = (comment) => {
      const ui = (comment && comment.user_info) || {};
      if (commentUid != null && Number(comment.user_id) === Number(commentUid)) return true;
      if (commentUid != null && ui.user_id != null && Number(ui.user_id) === Number(commentUid)) return true;
      if (myNumber && ui.school_number && String(ui.school_number) === String(myNumber)) return true;
      if (!myNumber && myName && ui.name === myName) return true;
      return false;
    };

    const courses = [];
    const warnings = [];

    // 3) 逐门课程：学习内容 + 完成状态 + 汇总 + 讨论
    for (const item of list) {
      const cid = item.classroom_id;
      const ownUv = uvOfItem(item);
      const courseUv = ownUv || baseUv || '';
      const H = headersForUv(courseUv);
      const courseUrl = `https://www.yuketang.cn/v2/web/studentLog/${cid}?university_id=${courseUv}&platform_id=3&classroom_id=${cid}&content_url=&tab=content`;
      const discussUrl = `https://www.yuketang.cn/v2/web/studentLog/${cid}?university_id=${courseUv}&platform_id=3&classroom_id=${cid}&content_url=&tab=discuss`;
      const course = {
        id: `yt-${cid}`,
        platform: 'yuketang',
        courseId: String(cid),
        classroomId: cid,
        name: (item.course && item.course.name) || item.name || `课程 ${cid}`,
        teacher: (item.teacher && item.teacher.name) || '',
        className: item.name || '',
        courseSign: '',
        sku: null,
        universityId: courseUv,
        url: courseUrl,
        discussUrl,
        progress: 0,
        score: 0,
        unitDone: 0,
        unitTotal: 0,
        chapters: [],
        assignments: [],
        discussions: [],
        announcements: [],
        discussionEnabled: true,
      };

      try {
        const clsRes = await fetchJson(`/v2/api/web/classrooms/${cid}?role=5`, H);
        const cd = (clsRes && clsRes.data) || {};
        const sign = cd.course_sign || item.course_sign || '';
        const sku = cd.free_sku_id != null ? cd.free_sku_id : item.free_sku_id != null ? item.free_sku_id : null;
        course.courseSign = sign;
        course.sku = sku;
        course.name = cd.course_name || course.name;
        course.teacher = cd.teacher_name || course.teacher;
        course.className = cd.name || course.className;
        // 课程设置里的 discussion 开关决定网页端是否显示讨论区；
        // 关闭时 topics 接口仍可能返回其它课程的话题，必须跳过以免误计待办。
        if (cd.settings && cd.settings.discussion === false) course.discussionEnabled = false;

        if (sign) {
          const q = `term=latest&uv_id=${courseUv}&classroom_id=${cid}`;
          const [chapJ, schedJ] = await Promise.all([
            fetchJson(`/mooc-api/v1/lms/learn/course/chapter?cid=${cid}&sign=${encodeURIComponent(sign)}&${q}`, H),
            fetchJson(`/mooc-api/v1/lms/learn/course/schedule?cid=${cid}&sign=${encodeURIComponent(sign)}&${q}`, H),
          ]);
          const schedules = (schedJ && schedJ.data && schedJ.data.leaf_schedules) || {};
          const chaps = (chapJ && chapJ.data && chapJ.data.course_chapter) || [];
          for (const ch of chaps) {
            const leavesOut = [];
            for (const item of ch.section_leaf_list || []) {
              // section_leaf_list 的项有两种形态：带嵌套 leaf_list 的「节」容器，
              // 或直接任务点叶子。必须展开容器，否则会用节 id 去查 leaf_schedules
              // （该表以真实任务点 id 为键），导致视频全部误判为未完成。
              const inner = Array.isArray(item.leaf_list) ? item.leaf_list : [item];
              for (const leaf of inner) {
                const rawSched = schedules[String(leaf.id)] !== undefined ? schedules[String(leaf.id)] : schedules[leaf.id];
                leavesOut.push(classifyLeaf(leaf, rawSched));
              }
            }
            course.chapters.push({ name: ch.name || '未分类', leaves: leavesOut });
          }
          for (const ch of course.chapters) {
            for (const l of ch.leaves) {
              if (l.hasObjectSchedule) course.assignments.push(l);
            }
          }
        }

        if (sku != null) {
          try {
            const statJ = await fetchJson(`/c27/online_courseware/course/classroom/${cid}/${sku}/study_stat/?classroom_id=${cid}&term=latest&uv_id=${courseUv}`, H);
            const sd = (statJ && statJ.data) || {};
            course.progress = Number(sd.study_progress) || 0;
            course.score = Number(sd.score) || 0;
            course.unitTotal = Number(sd.unit_progress && sd.unit_progress.total) || 0;
            course.unitDone = Number(sd.unit_progress && sd.unit_progress.completed) || 0;
          } catch (e) {
            course.studyError = '学习统计获取失败：' + (e.message || e);
            warnings.push(`${course.name}：${course.studyError}`);
          }
        }
      } catch (e) {
        course.error = e.message || String(e);
        warnings.push(`${course.name}：${course.error}`);
      }

      // 讨论区
      try {
        const topics = [];
        if (course.discussionEnabled !== false) {
          let offset = 0;
          for (let page = 0; page < 20; page++) {
            const j = await fetchJson(`/v/discussion/v2/topics/?limit=100&offset=${offset}&cid=${cid}&ol=1&rank=1&name=`, H);
            const results = (j && j.data && j.data.results) || [];
            topics.push(...results);
            const count = Number(j && j.data && j.data.count) || 0;
            offset += results.length;
            if (!results.length || results.length < 100 || offset >= count) break;
          }
        }
        for (const t of topics) {
          if (commentUid == null && t.id != null) {
            commentUid = await findCommentUidFromInfo(cid, t.id, H);
          }
          const myComments = [];
          let fetchedCount = 0;
          let reported = Number(t.commented) || 0;
          let off = 0;
          for (let page = 0; page < 20; page++) {
            const j = await fetchJson(`/v/discussion/v2/comment/list/${t.id}/?cid=${cid}&limit=100&offset=${off}`, H);
            const results = (j && j.data && j.data.results) || [];
            const total = j && j.data && j.data.count != null ? Number(j.data.count) : 0;
            if (j && j.data && j.data.count != null) reported = total;
            fetchedCount += results.length;
            const walk = (arr) => {
              for (const c of arr || []) {
                if (!c) continue;
                if (c.deleted !== true && matchMe(c)) {
                  const content = c.content || {};
                  const text = (content.app_text || stripHtml(content.text || '')).trim();
                  myComments.push({
                    id: c.id,
                    text: text.slice(0, 200),
                    score: numOrNull(c.score),
                    timeMs: c.create_time || null,
                  });
                }
                if (Array.isArray(c.replys) && c.replys.length) walk(c.replys);
              }
            };
            walk(results);
            off += results.length;
            if (!results.length || results.length < 100 || off >= total) break;
          }
          const content = t.content || {};
          course.discussions.push({
            id: t.id,
            title: String(t.topic_name || '未命名话题').trim(),
            publishTimeMs: t.publish_time || null,
            topicType: t.topic_type != null ? t.topic_type : null,
            commentCount: fetchedCount,
            commentsReported: reported,
            iCommented: myComments.length > 0,
            myComments,
            contentSnippet: (content.app_text || stripHtml(content.text || '')).trim().slice(0, 200),
            url: discussUrl,
          });
        }
      } catch (e) {
        course.discussionsError = e.message || String(e);
        warnings.push(`${course.name} 讨论区：${course.discussionsError}`);
      }

      courses.push(course);
    }

    // 4) 公告（放在所有讨论之后，确保 commentUid 已确定；按课程各自的 university_id 发请求）
    for (const c of courses) {
      try {
        const cUv = c.universityId || baseUv || '';
        const cHeaders = headersForUv(cUv);
        const results = [];
        let offset = 0;
        for (let page = 0; page < 10; page++) {
          const j = await fetchJson(`/v/discussion/v2/announcements/?cid=${c.classroomId}&limit=100&offset=${offset}`, cHeaders);
          let d = j && j.data;
          if (d && Array.isArray(d.data) && !Array.isArray(d.results)) {
            d = { count: d.data.length, results: d.data };
          }
          const arr = (d && d.results) || [];
          results.push(...arr);
          const count = Number(d && d.count) || 0;
          offset += arr.length;
          if (!arr.length || arr.length < 100 || offset >= count) break;
        }
        for (const a of results) {
          const content = a.content || {};
          const readUsers = Array.isArray(a.read_users) ? a.read_users.map(Number) : [];
          let publishTimeMs = a.publish_time || null;
          if (!publishTimeMs && a.app_publish_time) {
            const parsed = Date.parse(String(a.app_publish_time).replace(' ', 'T') + ':00+08:00');
            publishTimeMs = Number.isNaN(parsed) ? null : parsed;
          }
          c.announcements.push({
            id: a.id,
            title: String(a.topic_name || '未命名公告').trim(),
            publishTimeMs,
            publisher: a.publisher_name || (a.user_info && a.user_info.name) || '',
            read: commentUid != null ? readUsers.includes(Number(commentUid)) : null,
            readCount: readUsers.length,
            text: (content.app_text || stripHtml(content.text || '')).trim(),
            attachments: (content.accessory_list || []).map((f) => ({
              name: f.file_name || '',
              url: f.file_url || '',
              size: f.file_size || '',
              type: f.file_type || '',
            })),
            url: c.discussUrl,
          });
        }
      } catch (e) {
        c.announcementsError = e.message || String(e);
        warnings.push(`${c.name} 公告：${c.announcementsError}`);
      }
    }

    return {
      ok: true,
      data: {
        account: {
          userId: me.user_id,
          commentUserId: commentUid,
          universityId: accountUniversityId,
          name: myName,
          schoolNumber: myNumber,
        },
        courses,
        warnings,
        collectedAt: Date.now(),
      },
    };
  } catch (e) {
    if (e && (e.loginRequired || e.code === 'LOGIN_REQUIRED' || e.errorType === 'login_required')) {
      return {
        ok: false,
        errorType: 'login_required',
        message: e.message || '雨课堂登录状态已失效，请先在浏览器中打开 https://www.yuketang.cn 并登录。',
      };
    }
    return { ok: false, errorType: 'api_error', message: e && e.message ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// 后台调度：打开一个后台标签页到雨课堂，在页面上下文内执行采集后关闭
// ---------------------------------------------------------------------------

function adapterSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 在「最小化窗口」里打开采集页：用户看不到标签页跳动，采集完即关闭整个窗口
export async function collectYuketang() {
  let hidden = null;
  try {
    hidden = await openHiddenWindow('https://www.yuketang.cn/v2/web/index');
    const tabId = hidden.tabId;
    if (tabId == null) throw new Error('雨课堂采集窗口创建失败');
    const start = Date.now();
    let ready = false;
    while (Date.now() - start < 30000) {
      const t = await safeGetTab(tabId);
      if (!t) throw new Error('雨课堂采集窗口被意外关闭');
      const u = t.url || '';
      // 正常首页是 /v2/web/index，不会命中 /yuketang\.cn\/web\//；命中旧版 /web/ 落地页或 passport/login 才算登录失效
      if (/\bpassport|login/i.test(u) || /yuketang\.cn\/web\//.test(u)) {
        return { ok: false, errorType: 'login_required', message: '雨课堂需要登录，请先在浏览器打开雨课堂完成登录。' };
      }
      if (t.status === 'complete' && /yuketang\.cn/i.test(u)) {
        ready = true;
        break;
      }
      await adapterSleep(300);
    }
    if (!ready) throw new Error('雨课堂页面加载超时，请检查网络或稍后重试');
    await adapterSleep(500);
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectYuketangInPage,
      world: 'MAIN',
    });
    const res = results && results[0] && results[0].result;
    if (!res) throw new Error('雨课堂采集脚本没有返回结果');
    return res;
  } catch (e) {
    return { ok: false, errorType: 'exception', message: '雨课堂同步失败：' + (e && e.message ? e.message : String(e)) };
  } finally {
    await closeHiddenWindow(hidden);
  }
}
