// 课业罗盘 · 从 state 派生视图数据（讨论、公告、课程列表）
import { hasActionHint } from './model.js';

export function allCourses(state: any) {
  const yt = state?.platforms?.yuketang?.courses || [];
  const cx = state?.platforms?.chaoxing?.courses || [];
  return [
    ...yt.map((c: any, i: number) => ({ c, p: 'yuketang' as const, i })),
    ...cx.map((c: any, i: number) => ({ c, p: 'chaoxing' as const, i: 1000 + i })),
  ];
}

export function findCourse(state: any, courseId: string | null) {
  if (!courseId) return null;
  for (const p of ['yuketang', 'chaoxing']) {
    const c = (state?.platforms?.[p]?.courses || []).find((x: any) => x.id === courseId);
    if (c) return { course: c, platform: p };
  }
  return null;
}

export type DiscussionItem = {
  platform: 'yuketang' | 'chaoxing';
  course: any;
  t: any;
  done: boolean;
  neutral: boolean;
  pendingLabel: string;
  doneLabel: string;
  time: number;
  author: string;
  search: string;
};

export function buildDiscussions(state: any): DiscussionItem[] {
  const ytCourses = state?.platforms?.yuketang?.courses || [];
  const cxCourses = state?.platforms?.chaoxing?.courses || [];
  const discussions: DiscussionItem[] = [];
  for (const c of ytCourses) {
    for (const t of c.discussions || []) {
      discussions.push({
        platform: 'yuketang',
        course: c,
        t,
        done: !!t.iCommented,
        neutral: false,
        pendingLabel: '我未评论',
        doneLabel: '我评论了',
        time: t.publishTimeMs || 0,
        author: '',
        search: [t.title, c.name, t.contentSnippet, ...(t.myComments || []).map((m: any) => m.text)].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  for (const c of cxCourses) {
    for (const t of c.discussions || []) {
      const neutral = !t.isTeacherTopic;
      discussions.push({
        platform: 'chaoxing',
        course: c,
        t,
        done: !!t.iReplied,
        neutral,
        pendingLabel: '我未回复',
        doneLabel: '我回复了',
        time: t.createTimeMs || 0,
        author: t.author || '',
        search: [t.title, c.name, t.author, t.contentSnippet, t.myReply && t.myReply.text].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  return discussions;
}

export type AnnouncementItem = {
  platform: 'yuketang';
  course: any;
  a: any;
  hint: boolean;
  search: string;
};

export function buildAnnouncements(state: any): AnnouncementItem[] {
  const ytCourses = state?.platforms?.yuketang?.courses || [];
  const anns: AnnouncementItem[] = [];
  for (const c of ytCourses) {
    for (const a of c.announcements || []) {
      anns.push({
        platform: 'yuketang',
        course: c,
        a,
        hint: hasActionHint(a.text),
        search: [a.title, c.name, a.publisher, a.text, ...(a.attachments || []).map((f: any) => f.name)].filter(Boolean).join(' ').toLowerCase(),
      });
    }
  }
  return anns;
}
