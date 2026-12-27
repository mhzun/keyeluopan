// 课业罗盘 · 共享数据模型（后台 Service Worker 与看板页面共用，无任何 DOM / Chrome 依赖）

export const DEFAULT_DEADLINE_MS = 1801411199000; // 雨课堂默认「课程结束时间」2027-01-31 23:59:59

export function isDefaultDeadline(ms) {
  return Number(ms) === DEFAULT_DEADLINE_MS;
}

export function hasActionHint(text) {
  return /(上传|提交|摘抄|截止|完成|填写|打卡|作业|任务|报告|发送|发给|发给老师|整理|撰写|制作)/.test(String(text || ''));
}

function sum(list, fn) {
  return (list || []).reduce((n, x) => n + (fn(x) ? 1 : 0), 0);
}

function ignoredKeySet(state) {
  const arr = (state && state.ignored) || [];
  return new Set(arr.map((x) => (typeof x === 'string' ? x : x && x.key)).filter(Boolean));
}

function partitionIgnored(list, keys) {
  const kept = [];
  const dropped = [];
  for (const item of list) (keys.has(item.key) ? dropped : kept).push(item);
  return { kept, dropped };
}

/** 课程在待办 key / 课程维度统计里使用的 id：优先平台原生 courseId，缺失时回退到前端 id */
export function courseIdOf(course) {
  const c = course || {};
  const cid = c.courseId ?? c.id;
  return cid == null ? '' : String(cid);
}

/** 学习通作业在待办 key 里使用的 id：优先适配器给出的 id（有 workId 时为 workId 的字符串，否则为作业链接） */
export function workIdOf(work) {
  const w = work || {};
  const id = w.id ?? w.workId;
  return id == null ? '' : String(id);
}

const todoKey = {
  ytAssignment: (cid, a) => `yt:assignment:${cid}:${a.id}`,
  ytDiscussion: (cid, t) => `yt:discussion:${cid}:${t.id}`,
  ytClassroom: (cid, l) => `yt:classroom:${cid}:${l.id}`,
  ytAnnouncement: (cid, a) => `yt:announcement:${cid}:${a.id}`,
  cxWork: (cid, w) => `cx:work:${cid}:${workIdOf(w)}`,
  cxDiscussion: (cid, t) => `cx:discussion:${cid}:${t.id}`,
};

/** 待办按钮文案：尽量直达「能提交 / 能完成」的位置 */
export function todoActionLabel(t) {
  if (t.category === 'classroom') return '去签到';
  if (t.category === 'announcement') return '查看公告';
  if (t.category === 'discussion') return t.platform === 'yuketang' ? '去讨论区评论' : '去讨论区回复';
  return t.platform === 'chaoxing' ? '去提交作业' : '进入课程 · 点该作业提交';
}

/** 生成所有「待办 / 提醒」条目 */
export function buildTodos(state) {
  const official = [];
  const classroom = [];
  const announcements = [];
  const ignored = [];
  const ignoredKeys = ignoredKeySet(state);
  const yt = state?.platforms?.yuketang;
  const cx = state?.platforms?.chaoxing;

  // ---------- 雨课堂 ----------
  for (const c of yt?.courses || []) {
    const cid = courseIdOf(c);
    const base = {
      platform: 'yuketang',
      courseId: cid,
      courseName: c.name,
      courseTeacher: c.teacher || '',
      courseUrl: c.url || '',
    };
    // 作业 / 考核
    for (const a of c.assignments || []) {
      if (a.completed) continue;
      official.push({
        ...base,
        key: todoKey.ytAssignment(cid, a),
        category: 'assignment',
        official: true,
        title: a.name,
        typeLabel: a.typeLabel || '考核',
        statusLabel: a.statusLabel || '未完成',
        statusKey: a.status || 'undone',
        deadlineMs: a.deadlineIsDefault ? null : a.deadlineMs || null,
        deadlineIsDefault: !!a.deadlineIsDefault,
        publishedMs: null,
        url: c.url || '',
        detail: a.deadlineIsDefault ? '雨课堂未给该考核设置单独截止时间（显示的 2027-01-31 为默认课程结束时间）' : '',
      });
    }
    // 讨论区
    for (const t of c.discussions || []) {
      if (t.iCommented) continue;
      official.push({
        ...base,
        key: todoKey.ytDiscussion(cid, t),
        category: 'discussion',
        official: true,
        title: t.title,
        typeLabel: '讨论区',
        statusLabel: '我未评论',
        statusKey: 'not_commented',
        deadlineMs: null,
        deadlineIsDefault: false,
        publishedMs: t.publishTimeMs || null,
        commentCount: t.commentCount ?? null,
        detail: t.contentSnippet || '',
        url: c.discussUrl || c.url || '',
      });
    }
    // 课堂活动未签到
    for (const ch of c.chapters || []) {
      for (const l of ch.leaves || []) {
        if (l.type !== 8 || l.completed) continue;
        classroom.push({
          ...base,
          key: todoKey.ytClassroom(cid, l),
          category: 'classroom',
          official: false,
          title: l.name,
          typeLabel: '课堂活动',
          statusLabel: l.statusLabel || '未签到',
          statusKey: l.status || 'undone',
          deadlineMs: null,
          deadlineIsDefault: false,
          publishedMs: null,
          url: c.url || '',
          detail: (ch.name ? ch.name + ' · ' : '') + '雨课堂课堂活动未签到，可能影响平时分',
        });
      }
    }
    // 公告里的「任务型」提醒
    for (const a of c.announcements || []) {
      if (!hasActionHint(a.text)) continue;
      announcements.push({
        ...base,
        key: todoKey.ytAnnouncement(cid, a),
        category: 'announcement',
        official: false,
        title: a.title,
        typeLabel: '公告',
        statusLabel: a.read === true ? '已读' : a.read === false ? '未读' : '已读状态未知',
        read: a.read,
        deadlineMs: null,
        deadlineIsDefault: false,
        publishedMs: a.publishTimeMs || null,
        publisher: a.publisher || '',
        detail: a.text || '',
        attachments: a.attachments || [],
        url: c.discussUrl || c.url || '',
      });
    }
  }

  // ---------- 学习通 ----------
  for (const c of cx?.courses || []) {
    const cid = courseIdOf(c);
    const base = {
      platform: 'chaoxing',
      courseId: cid,
      courseName: c.name,
      courseTeacher: c.teacher || '',
      courseUrl: c.url || '',
    };
    for (const w of c.works || []) {
      if (w.submitted) continue;
      official.push({
        ...base,
        key: todoKey.cxWork(cid, w),
        category: 'assignment',
        official: true,
        title: w.title,
        typeLabel: '作业',
        statusLabel: w.statusLabel || '未提交',
        statusKey: w.statusKey || 'unsubmitted',
        deadlineMs: w.deadlineMs || null,
        deadlineIsDefault: false,
        publishedMs: null,
        url: w.url || c.url || '',
        detail: w.answerWindow ? `作答时间：${w.answerWindow}` : '',
      });
    }
    if (!c.discussionsError) {
      for (const t of c.discussions || []) {
        if (!t.isTeacherTopic || t.iReplied) continue;
        official.push({
          ...base,
          key: todoKey.cxDiscussion(cid, t),
          category: 'discussion',
          official: true,
          title: t.title,
          typeLabel: '讨论区',
          statusLabel: '我未回复',
          statusKey: 'not_replied',
          deadlineMs: null,
          deadlineIsDefault: false,
          publishedMs: t.createTimeMs || null,
          replyCount: t.replyCount ?? null,
          publisher: t.author || '',
          detail: t.contentSnippet || '',
          url: c.url || '',
        });
      }
    }
  }

  const rank = (t) => (t.category === 'assignment' ? 0 : 1);
  official.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.category === 'assignment') {
      return (a.deadlineMs ?? Number.MAX_SAFE_INTEGER) - (b.deadlineMs ?? Number.MAX_SAFE_INTEGER);
    }
    return (b.publishedMs || 0) - (a.publishedMs || 0);
  });
  classroom.sort((a, b) => {
    const c = String(a.courseId).localeCompare(String(b.courseId));
    if (c !== 0) return c;
    return String(a.title).localeCompare(String(b.title), 'zh-CN');
  });

  const pOfficial = partitionIgnored(official, ignoredKeys);
  const pClassroom = partitionIgnored(classroom, ignoredKeys);
  const pAnn = partitionIgnored(announcements, ignoredKeys);
  const allIgnored = [...pOfficial.dropped, ...pClassroom.dropped, ...pAnn.dropped];
  for (const it of allIgnored) {
    const rec = ((state && state.ignored) || []).find((x) => (typeof x === 'string' ? x : x && x.key) === it.key);
    it.ignoredAt = rec && rec.at ? rec.at : null;
  }

  return {
    official: pOfficial.kept,
    classroom: pClassroom.kept,
    announcements: pAnn.kept,
    ignored: allIgnored,
    all: [...pOfficial.kept, ...pClassroom.kept, ...pAnn.kept],
  };
}

/** 顶部与总览使用的统计 */
export function computeStats(state) {
  const ytCourses = state?.platforms?.yuketang?.courses || [];
  const cxCourses = state?.platforms?.chaoxing?.courses || [];

  // 已忽略的待办既不计入分母也不计入完成数（忽略 = 这项不做了），
  // 按条目 key 逐条过滤，而不是用「忽略条数」去减总数：
  // 这样数据里已不存在的旧忽略项不会压低分母，被忽略后又完成的条目也不会让完成数超过总数。
  const ignoredKeys = ignoredKeySet(state);
  const isIgnored = (key) => ignoredKeys.has(key);

  const ytAssignments = [];
  const ytDiscussions = [];
  const cxWorks = [];
  const cxDiscussions = [];
  let cxStudentTopics = 0;
  let classroomTotal = 0;
  let classroomDone = 0;
  let announcementsTotal = 0;
  let announcementHints = 0;
  let unreadAnnouncements = 0;

  for (const c of ytCourses) {
    const cid = courseIdOf(c);
    for (const a of c.assignments || []) {
      if (isIgnored(todoKey.ytAssignment(cid, a))) continue;
      ytAssignments.push(a);
    }
    for (const t of c.discussions || []) {
      if (isIgnored(todoKey.ytDiscussion(cid, t))) continue;
      ytDiscussions.push(t);
    }
    for (const ch of c.chapters || []) {
      for (const l of ch.leaves || []) {
        if (l.type !== 8) continue;
        if (isIgnored(todoKey.ytClassroom(cid, l))) continue;
        classroomTotal += 1;
        if (l.completed) classroomDone += 1;
      }
    }
    for (const a of c.announcements || []) {
      announcementsTotal += 1;
      if (a.read === false) unreadAnnouncements += 1;
      if (!hasActionHint(a.text)) continue;
      if (isIgnored(todoKey.ytAnnouncement(cid, a))) continue;
      announcementHints += 1;
    }
  }

  for (const c of cxCourses) {
    const cid = courseIdOf(c);
    for (const w of c.works || []) {
      if (isIgnored(todoKey.cxWork(cid, w))) continue;
      cxWorks.push(w);
    }
    for (const t of c.discussions || []) {
      if (!t.isTeacherTopic) {
        cxStudentTopics += 1;
        continue;
      }
      if (isIgnored(todoKey.cxDiscussion(cid, t))) continue;
      cxDiscussions.push(t);
    }
  }

  const bucket = (list, doneOf) => {
    const total = list.length;
    const done = sum(list, doneOf);
    return { total, done, pending: Math.max(0, total - done) };
  };
  const ytAssignmentsB = bucket(ytAssignments, (a) => a.completed);
  const ytDiscussionsB = bucket(ytDiscussions, (t) => t.iCommented);
  const cxWorksB = bucket(cxWorks, (w) => w.submitted);
  const cxDiscussionsB = bucket(cxDiscussions, (t) => t.iReplied);

  const officialTotal = ytAssignmentsB.total + ytDiscussionsB.total + cxWorksB.total + cxDiscussionsB.total;
  const officialDone = ytAssignmentsB.done + ytDiscussionsB.done + cxWorksB.done + cxDiscussionsB.done;
  const officialPending = Math.max(0, officialTotal - officialDone);

  const todos = buildTodos(state);

  const warnings = [];
  for (const c of ytCourses) {
    if (c.error) warnings.push({ platform: 'yuketang', course: c.name, message: c.error });
    if (c.discussionsError) warnings.push({ platform: 'yuketang', course: c.name, message: '讨论区读取失败：' + c.discussionsError });
    if (c.announcementsError) warnings.push({ platform: 'yuketang', course: c.name, message: '公告读取失败：' + c.announcementsError });
    if (c.studyError) warnings.push({ platform: 'yuketang', course: c.name, message: c.studyError });
  }
  for (const c of cxCourses) {
    for (const k of ['chaptersError', 'discussionsError', 'worksError', 'examError', 'tasksError']) {
      if (c[k]) warnings.push({ platform: 'chaoxing', course: c.name, message: c[k] });
    }
  }

  // 已忽略明细按「当前仍存在的条目」统计，与 ignoredCount 保持同一口径
  const ignoredBreakdown = { assignment: 0, discussion: 0, classroom: 0, announcement: 0 };
  for (const t of todos.ignored) {
    if (Object.prototype.hasOwnProperty.call(ignoredBreakdown, t.category)) ignoredBreakdown[t.category] += 1;
  }

  return {
    officialTotal,
    officialDone,
    officialPending,
    officialRate: officialTotal ? Math.min(100, Math.max(0, Math.round((officialDone / officialTotal) * 100))) : 100,
    ytAssignments: ytAssignmentsB,
    ytDiscussions: ytDiscussionsB,
    cxWorks: cxWorksB,
    cxDiscussions: cxDiscussionsB,
    cxStudentTopics,
    classrooms: { total: classroomTotal, done: classroomDone, missed: Math.max(0, classroomTotal - classroomDone) },
    announcements: { total: announcementsTotal, hints: announcementHints, unread: unreadAnnouncements },
    courses: { yuketang: ytCourses.length, chaoxing: cxCourses.length },
    todos,
    officialTodos: todos.official,
    classroomTodos: todos.classroom,
    announcementTodos: todos.announcements,
    ignoredTodos: todos.ignored,
    ignoredCount: todos.ignored.length,
    ignoredBreakdown,
    warnings,
  };
}

/** 单门课程的摘要（卡片、抽屉用） */
export function courseSummary(course) {
  if (course.platform === 'yuketang') {
    const leaves = (course.chapters || []).flatMap((ch) => ch.leaves || []);
    const classrooms = leaves.filter((l) => l.type === 8);
    const assignments = course.assignments || [];
    const discussions = course.discussions || [];
    const anns = course.announcements || [];
    return {
      platform: 'yuketang',
      assignmentsTotal: assignments.length,
      assignmentsDone: sum(assignments, (a) => a.completed),
      classroomsTotal: classrooms.length,
      classroomsDone: sum(classrooms, (l) => l.completed),
      leavesTotal: leaves.length,
      leavesDone: sum(leaves, (l) => l.completed),
      discussionsTotal: discussions.length,
      discussionsDone: sum(discussions, (t) => t.iCommented),
      announcementsTotal: anns.length,
      announcementsUnread: sum(anns, (a) => a.read === false),
      announcementsHints: anns.filter((a) => hasActionHint(a.text)).length,
      progress: Number(course.progress) || 0,
      score: Number(course.score) || 0,
      unitDone: course.unitDone || 0,
      unitTotal: course.unitTotal || 0,
      hasContent: leaves.length > 0,
    };
  }
  const sections = (course.chapters || []).flatMap((ch) => ch.sections || []);
  const works = course.works || [];
  const discussions = course.discussions || [];
  const teacherTopics = discussions.filter((t) => t.isTeacherTopic);
  return {
    platform: 'chaoxing',
    worksTotal: works.length,
    worksDone: sum(works, (w) => w.submitted),
    worksPendingReview: sum(works, (w) => w.statusKey === 'pending_review'),
    worksCompleted: sum(works, (w) => w.statusKey === 'completed'),
    chaptersTotal: sections.length,
    chaptersDone: sum(sections, (s) => s.completed),
    teacherTopicsTotal: teacherTopics.length,
    teacherTopicsDone: sum(teacherTopics, (t) => t.iReplied),
    studentTopicsTotal: discussions.length - teacherTopics.length,
    discussionsTotal: discussions.length,
    examsTotal: (course.exams || []).length,
    tasksTotal: (course.tasks || []).length,
    pointsDone: course.pointsDone ?? null,
    pointsTotal: course.pointsTotal ?? null,
    hasContent: sections.length > 0,
  };
}

/** 状态文案 → 语义 key（学习通作业列表用） */
export function classifyWorkStatus(statusText, answerId) {
  const s = String(statusText || '').trim();
  if (/已完成|已批阅|已批改/.test(s)) return { submitted: true, statusKey: 'completed', statusLabel: s || '已完成' };
  if (/待批阅|已提交|待批改/.test(s)) return { submitted: true, statusKey: 'pending_review', statusLabel: s || '待批阅' };
  if (/未提交|未交|待提交|未完成|未开始|待完成/.test(s)) return { submitted: false, statusKey: 'unsubmitted', statusLabel: s || '未提交' };
  const submitted = !!answerId;
  return { submitted, statusKey: submitted ? 'pending_review' : 'unsubmitted', statusLabel: s || (submitted ? '已提交' : '未提交') };
}

/** 供雨课堂适配器 / 种子生成器共用的状态语义说明（纯文档用途） */
export const STATUS_LEGEND = {
  ytStatus: {
    1: '未开始',
    3: '待批阅',
    4: '已提交',
    5: '已完成',
  },
};
