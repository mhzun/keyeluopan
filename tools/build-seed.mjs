// 生成 extension/data/seed.js —— 将采集导出的 homework-data.json 转换为看板使用的统一数据模型。
// ⚠ 输出会包含真实姓名/学校/课程/平台 ID：提交仓库或对外分发前，必须运行 `node tools/sanitize-seed.mjs` 脱敏。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeStats, isDefaultDeadline } from '../extension/lib/model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'homework-data.json'), 'utf8'));

const TYPE_LABEL = { 0: '视频', 5: '考核', 6: '作业', 7: '练习/试卷', 8: '课堂', 9: '考试/练习' };

function classifyLeaf(id, leafinfoId, type, name, isScore, deadlineMs, val) {
  const t = Number(type);
  const base = {
    id,
    leafinfoId,
    name: String(name || '未命名内容').replace(/[\u200b-\u200d\ufeff]/g, '').trim(),
    type: t,
    typeLabel: TYPE_LABEL[t] || '其他',
    isScore: !!isScore,
    deadlineMs: deadlineMs || null,
    deadlineIsDefault: isDefaultDeadline(deadlineMs),
    completed: false,
    status: 'undone',
    statusLabel: t === 8 ? '未签到' : '未完成',
    score: null,
    scoreText: null,
    schedule: val,
    hasObjectSchedule: false,
  };
  if (val === 1) {
    base.completed = true;
    base.status = 'done';
    base.statusLabel = t === 8 ? '已签到' : '已完成';
    return base;
  }
  if (val === 0 || val == null) return base;
  if (typeof val === 'object') {
    base.hasObjectSchedule = true;
    const total = Number(val.total) || 0;
    const done = Number(val.done) || 0;
    if (Object.prototype.hasOwnProperty.call(val, 'status')) {
      const st = Number(val.status);
      base.score = val.score != null ? Number(val.score) : null;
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
        base.scoreText = `${base.score ?? 0}+`;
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

function parseUnit(unit) {
  const m = String(unit || '').match(/(\d+)\s*\/\s*(\d+)/);
  return m ? { done: Number(m[1]), total: Number(m[2]) } : { done: 0, total: 0 };
}

function parseWindow(text) {
  if (!text) return { startMs: null, endMs: null };
  const m = String(text).match(/(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s*至\s*(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
  if (!m) return { startMs: null, endMs: null };
  const now = new Date('2026-12-19T12:00:00+08:00');
  const toMs = (mo, d, hh, mm) => {
    const y = now.getFullYear();
    let dt = new Date(y, Number(mo) - 1, Number(d), Number(hh), Number(mm), 0, 0);
    if (dt.getTime() > now.getTime() + 60 * 86400000) dt = new Date(y - 1, Number(mo) - 1, Number(d), Number(hh), Number(mm), 0, 0);
    if (dt.getTime() < now.getTime() - 180 * 86400000) dt = new Date(y + 1, Number(mo) - 1, Number(d), Number(hh), Number(mm), 0, 0);
    return dt.getTime();
  };
  return { startMs: toMs(m[1], m[2], m[3], m[4]), endMs: toMs(m[5], m[6], m[7], m[8]) };
}

function parseCnDateTime(text) {
  if (!text) return null;
  const s = String(text).trim();
  let ms = Date.parse(s.replace(' ', 'T') + (s.length <= 16 ? ':00+08:00' : '+08:00'));
  if (Number.isNaN(ms)) ms = Date.parse(s + '+08:00');
  return Number.isNaN(ms) ? null : ms;
}

// ---------------- 雨课堂 ----------------
const ytRaw = raw.yuketang;
const ytUser = ytRaw.user;
const uv = ytUser.university_id;
const ytCourses = ytRaw.courses.map((c) => {
  const cid = c.cid;
  const chapters = (c.chapters || []).map((ch) => ({
    name: ch.name || '未分类',
    leaves: (ch.leaves || []).map((t) => classifyLeaf(...t)),
  }));
  const assignments = chapters.flatMap((ch) => ch.leaves).filter((l) => l.hasObjectSchedule);
  const unit = parseUnit(c.study?.unit);
  const url = `https://www.yuketang.cn/v2/web/studentLog/${cid}?university_id=${uv}&platform_id=3&classroom_id=${cid}&content_url=&tab=content`;
  const discussUrl = `https://www.yuketang.cn/v2/web/studentLog/${cid}?university_id=${uv}&platform_id=3&classroom_id=${cid}&content_url=&tab=discuss`;
  const discussions = (c.discussions || []).map((t) => ({
    id: t.topicId,
    title: String(t.title || '').trim(),
    publishTimeMs: t.publishTimeMs || null,
    topicType: t.topicType ?? null,
    commentCount: t.commentsFetched ?? t.commentsReported ?? 0,
    commentsReported: t.commentsReported ?? null,
    iCommented: !!t.iCommented,
    myComments: (t.myComments || []).map((my) => ({
      id: my.id,
      text: String(my.text || '').trim(),
      score: my.score ?? null,
      timeMs: my.timeMs || null,
    })),
    contentSnippet: '',
    url: discussUrl,
  }));
  const announcements = (c.announcements || []).map((a) => ({
    id: a.id,
    title: String(a.title || '').trim(),
    publishTimeMs: parseCnDateTime(a.publish),
    publisher: a.publisher || '',
    read: a.read ?? null,
    readCount: a.readCount ?? 0,
    text: String(a.text || '').trim(),
    attachments: (a.attachments || []).map((name) => ({ name, url: '', size: '', type: '' })),
    url: discussUrl,
  }));
  return {
    id: `yt-${cid}`,
    platform: 'yuketang',
    courseId: String(cid),
    classroomId: cid,
    name: c.name,
    teacher: c.teacher || '',
    className: '',
    courseSign: c.sign || '',
    sku: c.sku ?? null,
    url,
    discussUrl,
    progress: Number(c.study?.progress) || 0,
    score: Number(c.study?.score) || 0,
    unitDone: unit.done,
    unitTotal: unit.total,
    chapters,
    assignments,
    discussions,
    announcements,
  };
});

// ---------------- 学习通 ----------------
const cxRaw = raw.chaoxing;
const cxCourseRaw = cxRaw.courses[0];
const cxUrl = `https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=${cxCourseRaw.courseId}&clazzid=${cxCourseRaw.clazzid}&cpi=${cxCourseRaw.cpi}&enc=${cxCourseRaw.stuPageEnc}&t=1797646426869&pageHeader=0&v=2&hideHead=0`;
const cxWorks = (cxCourseRaw.works || []).map((w) => {
  const win = parseWindow(w.answerWindow);
  const submitted = true; // 采集时列表进度 12/12，全部已提交
  const statusKey = w.status === '已完成' ? 'completed' : w.status === '待批阅' ? 'pending_review' : 'submitted';
  const taskUrl = `https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=${cxCourseRaw.courseId}&classId=${cxCourseRaw.clazzid}&cpi=${cxCourseRaw.cpi}&workId=${w.workId}&answerId=${w.answerId}&enc=${w.enc}`;
  return {
    id: String(w.workId),
    workId: w.workId,
    answerId: w.answerId,
    enc: w.enc,
    title: String(w.title || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim(),
    answerWindow: w.answerWindow || null,
    answerStartMs: win.startMs,
    answerEndMs: win.endMs,
    deadlineMs: win.endMs,
    submittedAtText: w.submittedAt || null,
    submittedAtMs: w.submittedAt ? parseWindow(`${w.submittedAt} 至 ${w.submittedAt}`).startMs : null,
    submitted,
    statusKey,
    statusLabel: w.status || (submitted ? '已提交' : '未提交'),
    fullScore: null,
    questionCount: null,
    url: taskUrl,
  };
});
const cxDiscussions = (cxCourseRaw.discussions || []).map((t) => ({
  id: String(t.topicId),
  topicId: t.topicId,
  uuid: '',
  title: String(t.title || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim() || '（无标题话题）',
  author: t.author || '',
  isTeacherTopic: !!t.isTeacherTopic,
  createTimeMs: t.createTimeMs || null,
  replyCount: t.replyCount ?? 0,
  contentSnippet: '',
  iReplied: !!t.myReply,
  myReply: t.myReply
    ? {
        replyId: t.myReply.replyId,
        text: '',
        timeMs: t.myReply.timeMs || null,
        hasAttachment: !!t.myReply.hasAttachment,
        attachments: [],
      }
    : null,
  url: cxUrl,
}));
const cxChapters = (cxCourseRaw.chapters || []).map((ch) => ({
  name: ch.name || '未命名章节',
  sections: (ch.sections || []).map((s) => ({
    id: String(s[0]),
    title: String(s[1] || '').trim(),
    completed: s[2] === 'done',
    status: s[2] === 'done' ? 'done' : 'undone',
    statusLabel: s[2] === 'done' ? '已完成' : '未完成',
  })),
}));
const cxSectionsAll = cxChapters.flatMap((c) => c.sections);
const cxCourse = {
  id: `cx-${cxCourseRaw.courseId}`,
  platform: 'chaoxing',
  courseId: cxCourseRaw.courseId,
  clazzid: cxCourseRaw.clazzid,
  cpi: cxCourseRaw.cpi,
  bbsid: cxCourseRaw.bbsid,
  name: cxCourseRaw.name,
  teacher: cxCourseRaw.teacher || '',
  className: cxCourseRaw.className || '',
  fid: String(cxRaw.user?.fid ?? ''), // 从采集数据派生，不硬编码真实 fid
  url: cxUrl,
  taskPoints: cxCourseRaw.taskPoints || '',
  taskProgress: 100,
  pointsDone: 66,
  pointsTotal: 66,
  chapters: cxChapters,
  works: cxWorks,
  discussions: cxDiscussions,
  exams: [],
  examStatus: 'none',
  examText: cxCourseRaw.exam?.text || '暂无考试',
  tasks: [],
  taskStatus: 'none',
  taskText: cxCourseRaw.taskTab || '暂无任务',
};

const seedTime = Date.parse('2026-12-19T10:30:00+08:00');

const state = {
  schemaVersion: 1,
  seededAt: seedTime,
  syncedAt: seedTime,
  attemptedAt: seedTime,
  sources: {
    yuketang: { status: 'seed', at: seedTime, message: '演示快照（虚构数据）' },
    chaoxing: { status: 'seed', at: seedTime, message: '演示快照（虚构数据）' },
  },
  user: {
    name: ytUser.name,
    schoolNumber: ytUser.school_number,
    school: '示例大学', // 占位：采集 JSON 不含学校名；重新生成时如需真实值请填入，提交前必须经 sanitize-seed.mjs 脱敏
  },
  platforms: {
    yuketang: {
      platform: 'yuketang',
      account: {
        userId: ytUser.user_id,
        commentUserId: ytUser.comment_user_id,
        universityId: ytUser.university_id,
        name: ytUser.name,
        schoolNumber: ytUser.school_number,
      },
      courses: ytCourses,
    },
    chaoxing: {
      platform: 'chaoxing',
      account: {
        uid: cxRaw.user.uid,
        fid: cxRaw.user.fid,
        name: '张三', // 演示用虚构名；雨课堂侧真实姓名由 tools/sanitize-seed.mjs 统一替换为同一虚构名
        schoolName: '示例大学',
      },
      courses: [cxCourse],
    },
  },
  knownPending: [],
};

// 基线：初始待办，用于后续同步时判断「新增待办」
const stats = computeStats(state);
state.knownPending = stats.officialTodos.map((t) => t.key);

const outDir = path.join(ROOT, 'extension', 'data');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'seed.js');
const content = `// 此文件由 tools/build-seed.mjs 生成，请勿手改。⚠ 含真实数据，提交/分发前必须运行 tools/sanitize-seed.mjs 脱敏。\n// 用于扩展首次安装时的初始快照与界面预览。\n\nexport const SEED_COLLECTED_AT = ${seedTime};\n\nexport const SEED_STATE = ${JSON.stringify(state, null, 2)};\n`;
fs.writeFileSync(outFile, content, 'utf8');

console.log('seed written:', outFile, `(${(content.length / 1024).toFixed(1)} KB)`);
console.log('yuketang courses:', ytCourses.length, '| assignments:', ytCourses.reduce((n, c) => n + c.assignments.length, 0), '| discussions:', ytCourses.reduce((n, c) => n + c.discussions.length, 0), '| announcements:', ytCourses.reduce((n, c) => n + c.announcements.length, 0));
console.log('chaoxing courses:', 1, '| works:', cxWorks.length, '| discussions:', cxDiscussions.length, '| chapters:', cxSectionsAll.length);
console.log('official:', JSON.stringify({ total: stats.officialTotal, done: stats.officialDone, pending: stats.officialPending, rate: stats.officialRate }));
console.log('pending official keys:', stats.officialTodos.map((t) => t.key + ' :: ' + t.title).join('\n  '));
console.log('classroom missed:', stats.classrooms.missed, '| announcement hints:', stats.announcements.hints, '| warnings:', stats.warnings.length);
for (const w of stats.warnings) console.log('  WARN:', w);
