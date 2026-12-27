import type { CSSProperties } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowRight02Icon, InformationCircleIcon } from '@hugeicons/core-free-icons';
import { GlassTabs } from '@/components/liquid-glass';
import { EmptyState } from '@/ui/Brand';
import { useApp } from '@/lib/app-context';
import { allCourses } from '@/lib/derive';
import { courseProgress, pendingKeyOf, pendingMapOf, PLATFORM_LABEL } from '@/lib/format';
import { courseSummary } from '@/lib/model.js';

export function CoursesView() {
  const { state, stats, ui, setUi, openCourse } = useApp();
  const ytCourses = state.platforms.yuketang?.courses || [];
  const cxCourses = state.platforms.chaoxing?.courses || [];
  const pendingMap = pendingMapOf(stats);
  const all = allCourses(state);

  let items = all.filter(({ p }) => ui.courseFilter === 'all' || ui.courseFilter === p);
  const q = ui.query.trim().toLowerCase();
  if (q) items = items.filter(({ c }) => [c.name, c.teacher, c.className].filter(Boolean).join(' ').toLowerCase().includes(q));
  const rankOf = (x: (typeof all)[number]) => ((pendingMap.get(pendingKeyOf(x.p, x.c)) || 0) > 0 ? 0 : 1);
  items.sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    const pa = pendingMap.get(pendingKeyOf(a.p, a.c)) || 0;
    const pb = pendingMap.get(pendingKeyOf(b.p, b.c)) || 0;
    if (pa !== pb) return pb - pa;
    if (ui.courseFilter === 'all') {
      const ga = courseProgress(a.c);
      const gb = courseProgress(b.c);
      if (ga !== gb) return ga - gb;
    }
    return a.i - b.i;
  });

  const tabs = [
    { id: 'all' as const, label: '全部课程', n: all.length },
    { id: 'yuketang' as const, label: '雨课堂', n: ytCourses.length },
    { id: 'chaoxing' as const, label: '学习通', n: cxCourses.length },
  ];
  const filtered = ui.courseFilter !== 'all' || !!q;

  return (
    <div className="view-enter">
      <div className="view-toolbar">
        <div className="tabs-scroll">
          <GlassTabs<'all' | 'yuketang' | 'chaoxing'>
            aria-label="课程平台"
            size="md"
            value={ui.courseFilter}
            onValueChange={(v) => setUi({ courseFilter: v })}
            highlightClassName="bg-white dark:bg-[#2f6a58]"
            options={tabs.map((tb) => ({
              value: tb.id,
              label: (
                <span className="tab-label">
                  {tb.label}
                  <span className="tab-count">{tb.n}</span>
                </span>
              ),
            }))}
          />
        </div>
        <div className="toolbar-right">
          <span className="result-summary">
            {q ? `“${ui.query.trim()}” · ` : ''}共 <b>{items.length}</b> 门
          </span>
          {filtered ? (
            <button type="button" className="link-btn" onClick={() => setUi({ query: '', courseFilter: 'all' })}>
              清除筛选
            </button>
          ) : null}
        </div>
      </div>

      <p className="view-note">
        <HugeiconsIcon icon={InformationCircleIcon} />
        <span>点击任意课程卡片，查看章节与任务点明细、作业 / 考核、讨论区与公告；进度与待办数来自最近一次同步。</span>
      </p>

      {items.length ? (
        <div className="course-grid stagger" key={`${ui.courseFilter}-${ui.query}`}>
          {items.map(({ c, p }, idx) => {
            const s: any = courseSummary(c);
            const pct = courseProgress(c);
            const pending = pendingMap.get(pendingKeyOf(p, c)) || 0;
            let statsHtml: { n: string; total: number; label: string }[];
            let note: string;
            if (p === 'yuketang') {
              statsHtml = [
                { n: `${s.assignmentsDone}`, total: s.assignmentsTotal, label: '作业考核' },
                { n: `${s.discussionsDone}`, total: s.discussionsTotal, label: '讨论评论' },
                { n: `${s.classroomsDone}`, total: s.classroomsTotal, label: '课堂活动' },
              ];
              note = c.unitTotal ? `任务点 ${c.unitDone}/${c.unitTotal} · 得分 ${c.score ?? 0}` : `学习进度 ${pct}%`;
              if (c.error && !s.hasContent) note = '部分数据读取失败，可重新同步';
            } else {
              statsHtml = [
                { n: `${s.worksDone}`, total: s.worksTotal, label: '作业提交' },
                { n: `${s.chaptersDone}`, total: s.chaptersTotal, label: '章节完成' },
                { n: `${s.teacherTopicsDone}`, total: s.teacherTopicsTotal, label: '教师讨论' },
              ];
              note = `任务点 ${c.pointsDone ?? '—'}/${c.pointsTotal ?? '—'} · 考试 ${s.examsTotal} · 任务 ${s.tasksTotal}`;
            }
            return (
              <button
                key={c.id}
                type="button"
                className={`course-card tone-${p === 'yuketang' ? 'emerald' : 'blue'}`}
                style={{ '--i': Math.min(idx, 8), '--bar-delay': `${0.12 + (idx % 6) * 0.06}s` } as CSSProperties}
                onClick={() => openCourse(c.id)}
                aria-label={`查看《${c.name}》详情`}
              >
                <div className="course-top">
                  <span className={`tag tag-plat ${p}`}>
                    <i className="tag-dot" />
                    {PLATFORM_LABEL[p]}
                  </span>
                  {pending ? <span className="pending-chip">待办 {pending}</span> : <span className="pending-chip zero">无待办</span>}
                </div>
                <h3 title={c.name}>{c.name}</h3>
                <p className="course-teacher">
                  {c.teacher || '教师未标注'}
                  {c.className ? ` · ${c.className}` : ''}
                </p>
                <div className="course-progress-row">
                  <div className="bar">
                    <i style={{ width: `${pct}%` }} />
                  </div>
                  <span className="course-pct">
                    {pct}
                    <small>%</small>
                  </span>
                </div>
                <div className="course-stats">
                  {statsHtml.map((st) => (
                    <div key={st.label}>
                      <b>
                        {st.n}
                        <em>/{st.total}</em>
                      </b>
                      <span>{st.label}</span>
                    </div>
                  ))}
                </div>
                <div className="course-foot">
                  <span className="course-note">{note}</span>
                  <span className="course-more">
                    查看详情
                    <HugeiconsIcon icon={ArrowRight02Icon} />
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="panel empty-panel">
          <EmptyState title="没有找到匹配的课程" text="试试更换关键词，或切换上方平台筛选。" />
        </div>
      )}
    </div>
  );
}
