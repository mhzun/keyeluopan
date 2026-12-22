import { useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowUpRight01Icon, Cancel01Icon, Clock01Icon } from '@hugeicons/core-free-icons';
import { GlassButton, GlassTabs } from '@/components/liquid-glass';
import { PlatformMark } from '@/ui/Brand';
import { Ring } from '@/ui/Ring';
import { useApp } from '@/lib/app-context';
import { findCourse } from '@/lib/derive';
import { countdownInfo, courseProgress, fmtDateTime, fmtFull, PLATFORM_LABEL, sourceShort, TYPE_CHAR } from '@/lib/format';
import { courseSummary } from '@/lib/model.js';

function openUrl(url: string) {
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}

export function CourseDrawer() {
  const { state, drawerCourseId, closeCourse } = useApp();
  const [shownId, setShownId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState('chapters');
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (drawerCourseId) {
      setShownId(drawerCourseId);
      setTab('chapters');
      const raf = requestAnimationFrame(() => {
        setOpen(true);
        panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(raf);
    }
    setOpen(false);
    const t = setTimeout(() => setShownId(null), 340);
    return () => clearTimeout(t);
  }, [drawerCourseId]);

  useEffect(() => {
    if (!drawerCourseId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCourse();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerCourseId, closeCourse]);

  const found = useMemo(() => findCourse(state, shownId), [state, shownId]);
  if (!found) return null;
  const { course: c, platform: p } = found;
  const sm: any = courseSummary(c);
  const pct = courseProgress(c);
  const now = Date.now();

  const tabs =
    p === 'yuketang'
      ? [
          { id: 'chapters', label: '章节内容', n: (c.chapters || []).reduce((n: number, ch: any) => n + (ch.leaves || []).length, 0) },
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
  const curTab = tabs.some((t) => t.id === tab) ? tab : 'chapters';

  const chips: string[] = [];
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

  return (
    <div className={`drawer-layer ${open ? 'is-open' : ''}`} aria-hidden={!open}>
      <div className="drawer-backdrop" onClick={closeCourse} />
      <aside ref={panelRef} className="drawer-panel" role="dialog" aria-modal="true" aria-label={`${c.name} 课程详情`}>
        <div className="drawer-head">
          <div className="drawer-topline">
            <div className="drawer-tags">
              <span className={`tag tag-plat ${p}`}>
                <i className="tag-dot" />
                {PLATFORM_LABEL[p]}
              </span>
              <span className="tag tag-soft">{p === 'yuketang' ? '雨课堂课程' : '学习通课程'}</span>
              {c.className ? <span className="tag tag-soft">{c.className}</span> : null}
            </div>
            <GlassButton size="md" className="!w-10 !px-0" onClick={closeCourse} aria-label="关闭课程详情">
              <HugeiconsIcon icon={Cancel01Icon} />
            </GlassButton>
          </div>
          <h2>{c.name}</h2>
          <p className="drawer-sub">
            {c.teacher || '教师未标注'}
            {c.className ? ` · ${c.className}` : ''}
          </p>
          <div className="drawer-summary">
            <Ring pct={pct} size={88} stroke={7} className="drawer-ring">
              <b>
                {pct}
                <small>%</small>
              </b>
            </Ring>
            <div className="drawer-chips">
              {chips.map((x) => (
                <span key={x} className="drawer-chip">
                  {x}
                </span>
              ))}
            </div>
          </div>
        </div>

        <div className="drawer-tabs">
          <div className="tabs-scroll">
            <GlassTabs<string>
              aria-label="课程详情分类"
              size="md"
              value={curTab}
              onValueChange={setTab}
              highlightClassName="bg-white dark:bg-[#2f6a58]"
              options={tabs.map((t) => ({
                value: t.id,
                label: (
                  <span className="tab-label">
                    {t.label}
                    <span className="tab-count">{t.n}</span>
                  </span>
                ),
              }))}
            />
        </div>
        </div>

        <div className="drawer-body">
          {p === 'yuketang' ? (
            curTab === 'chapters' ? (
              <YtChapters c={c} />
            ) : curTab === 'assignments' ? (
              <YtAssignments c={c} now={now} />
            ) : curTab === 'discussions' ? (
              <YtDiscussions c={c} />
            ) : (
              <YtAnnouncements c={c} />
            )
          ) : curTab === 'chapters' ? (
            <CxChapters c={c} />
          ) : curTab === 'works' ? (
            <CxWorks c={c} now={now} />
          ) : curTab === 'discussions' ? (
            <CxDiscussions c={c} />
          ) : (
            <CxExams c={c} />
          )}
        </div>

        <div className="drawer-foot">
          <span>
            数据：{sourceShort(src)}
            {c.courseId ? ` · 课程号 ${c.courseId}` : ''}
          </span>
          <GlassButton
            size="md"
            material="tinted"
            className="bg-[#2a7d65] text-white dark:bg-[#2f8f73]"
            icon={<HugeiconsIcon icon={ArrowUpRight01Icon} />}
            onClick={() => openUrl(c.url || '')}
            disabled={!c.url}
          >
            在浏览器中打开课程
          </GlassButton>
        </div>
      </aside>
    </div>
  );
}

/* ---------------- 雨课堂 ---------------- */

function LeafRow({ l }: { l: any }) {
  const pillCls = l.completed ? (l.status === 'submitted_pending' ? 'warn' : 'ok') : l.type === 8 || l.type === 5 || l.type === 6 || l.type === 9 ? 'todo' : 'neutral';
  const pillLabel = l.statusLabel || (l.completed ? '已完成' : '未完成');
  const overdue = !l.completed && l.isScore && l.deadlineMs && !l.deadlineIsDefault && l.deadlineMs < Date.now();
  const due = l.isScore && l.deadlineMs && !l.deadlineIsDefault ? <span className={`leaf-due ${overdue ? 'over' : ''}`}>{fmtDateTime(l.deadlineMs)} 截止</span> : null;
  const score = l.scoreText != null ? <span className={`leaf-score ${l.scoreText === '--' ? 'muted' : ''}`}>{l.scoreText}</span> : null;
  return (
    <div className={`leaf ${l.completed ? 'done' : ''}`}>
      <span className={`leaf-type t${l.type}`}>{TYPE_CHAR[l.type] || '·'}</span>
      <span className="leaf-name" title={l.name}>
        {l.name}
      </span>
      <span className="leaf-side">
        {due}
        {score}
        <span className={`pill ${pillCls}`}>{pillLabel}</span>
      </span>
    </div>
  );
}

function YtChapters({ c }: { c: any }) {
  if (c.error && !(c.chapters || []).length) return <div className="drawer-empty">章节数据读取失败：{c.error}</div>;
  if (!(c.chapters || []).length) return <div className="drawer-empty">这门课暂无章节内容（可能尚未开课或未发布学习内容）。</div>;
  return (
    <>
      {(c.chapters || []).map((ch: any, i: number) => (
        <div key={i} className="chapter-block">
          <div className="chapter-title">
            <span className="ch-dot" />
            {ch.name || '未分类'}
            <span className="ch-count">{(ch.leaves || []).length} 项</span>
          </div>
          <div className="leaf-list">
            {(ch.leaves || []).length ? (ch.leaves || []).map((l: any) => <LeafRow key={l.id} l={l} />) : <div className="drawer-empty">本章暂无内容</div>}
          </div>
        </div>
      ))}
    </>
  );
}

function YtAssignments({ c, now }: { c: any; now: number }) {
  const list = c.assignments || [];
  if (!list.length) return <div className="drawer-empty">这门课暂无作业 / 考核数据。</div>;
  return (
    <div className="drawer-list">
      {list.map((a: any) => {
        const overdue = !a.completed && a.deadlineMs && !a.deadlineIsDefault && a.deadlineMs < now;
        const dl = a.deadlineIsDefault ? '未单独设置截止时间（页面默认 2027-01-31 23:59 仅为课程结束时间）' : a.deadlineMs ? `截止 ${fmtFull(a.deadlineMs)}` : '无截止时间';
        const cd = a.deadlineMs && !a.deadlineIsDefault ? countdownInfo(a.deadlineMs) : null;
        return (
          <div key={a.id} className={`detail-card ${overdue ? 'overdue' : ''}`}>
            <div className="detail-top">
              <h4>{a.name}</h4>
              <span className={`pill ${a.completed ? (a.status === 'submitted_pending' ? 'warn' : 'ok') : 'todo'}`}>{a.statusLabel || (a.completed ? '已完成' : '未完成')}</span>
            </div>
            <p className="detail-meta">
              {a.typeLabel || '考核'}
              {a.scoreText != null ? ` · 得分 ${a.scoreText}` : ''}
              {cd ? (
                <span className={`count-inline tone-${cd.tone}`}>
                  <HugeiconsIcon icon={Clock01Icon} />
                  {cd.text}
                </span>
              ) : null}
            </p>
            <p className="detail-sub">{dl}</p>
          </div>
        );
      })}
    </div>
  );
}

function YtDiscussions({ c }: { c: any }) {
  if (c.discussionsError) return <div className="drawer-empty">讨论区读取失败：{c.discussionsError}</div>;
  const list = c.discussions || [];
  if (!list.length) return <div className="drawer-empty">这门课暂无讨论话题。</div>;
  return (
    <div className="drawer-list">
      {list.map((t: any) => {
        const countNote = t.commentsReported != null && t.commentsReported !== t.commentCount ? `（接口显示 ${t.commentsReported} 条）` : '';
        return (
          <div key={t.id} className="detail-card">
            <div className="detail-top">
              <h4>{t.title}</h4>
              <span className={`pill ${t.iCommented ? 'ok' : 'todo'}`}>{t.iCommented ? '我评论了' : '我未评论'}</span>
            </div>
            <p className="detail-meta">
              {fmtDateTime(t.publishTimeMs) || '时间未知'} · 已读取 {t.commentCount ?? 0} 条评论{countNote}
            </p>
            {t.contentSnippet ? <p className="detail-sub">{t.contentSnippet}</p> : null}
            {(t.myComments || []).map((m: any, i: number) => (
              <div key={i} className="my-reply">
                <div className="my-reply-head">
                  我的评论
                  {m.score != null ? <span>得分 {m.score}</span> : null}
                  {m.timeMs ? <span>{fmtDateTime(m.timeMs)}</span> : null}
                </div>
                {m.text ? <p>{m.text}</p> : null}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function YtAnnouncements({ c }: { c: any }) {
  if (c.announcementsError) return <div className="drawer-empty">公告读取失败：{c.announcementsError}</div>;
  const list = c.announcements || [];
  if (!list.length) return <div className="drawer-empty">这门课暂无公告。</div>;
  return (
    <div className="drawer-list">
      {list.map((a: any) => {
        const readPill = a.read === true ? <span className="pill ok">已读</span> : a.read === false ? <span className="pill todo">未读</span> : <span className="pill neutral">已读状态未知</span>;
        const atts = a.attachments || [];
        return (
          <div key={a.id} className="detail-card">
            <div className="detail-top">
              <h4>{a.title}</h4>
              {readPill}
            </div>
            <p className="detail-meta">
              {a.publisher ? `发布人 ${a.publisher} · ` : ''}
              {fmtDateTime(a.publishTimeMs) || '时间未知'}
              {a.readCount ? ` · ${a.readCount} 人已读` : ''}
            </p>
            {a.text ? <p className="detail-sub pre">{a.text}</p> : null}
            {atts.length ? (
              <div className="att-list">
                {atts.map((f: any, i: number) =>
                  f.url ? (
                    <button key={i} type="button" className="att-chip link" onClick={() => openUrl(f.url)}>
                      {f.name}
                    </button>
                  ) : (
                    <span key={i} className="att-chip">
                      {f.name}
                    </span>
                  ),
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------- 学习通 ---------------- */

function CxChapters({ c }: { c: any }) {
  if (c.chaptersError) return <div className="drawer-empty">章节读取失败：{c.chaptersError}</div>;
  const units = c.chapters || [];
  if (!units.length) return <div className="drawer-empty">这门课暂无章节数据。</div>;
  return (
    <>
      {units.map((u: any, i: number) => (
        <div key={i} className="chapter-block">
          <div className="chapter-title">
            <span className="ch-dot blue" />
            {u.name}
            <span className="ch-count">{(u.sections || []).length} 节</span>
          </div>
          <div className="leaf-list">
            {(u.sections || []).map((s: any, j: number) => (
              <div key={j} className={`leaf ${s.completed ? 'done' : ''}`}>
                <span className="leaf-type t0">{s.completed ? '✓' : '节'}</span>
                <span className="leaf-name" title={s.title}>
                  {s.title || '未命名小节'}
                </span>
                <span className="leaf-side">
                  <span className={`pill ${s.completed ? 'ok' : 'todo'}`}>{s.statusLabel || (s.completed ? '已完成' : '未完成')}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

function CxWorks({ c, now }: { c: any; now: number }) {
  if (c.worksError) return <div className="drawer-empty">作业读取失败：{c.worksError}</div>;
  const list = c.works || [];
  if (!list.length) return <div className="drawer-empty">这门课暂无作业。</div>;
  return (
    <div className="drawer-list">
      {list.map((w: any) => {
        const pillCls = w.statusKey === 'completed' ? 'ok' : w.statusKey === 'pending_review' ? 'warn' : 'todo';
        const overdue = !w.submitted && w.deadlineMs && w.deadlineMs < now;
        const meta: string[] = [];
        if (w.answerWindow) meta.push(`作答时间 ${w.answerWindow}`);
        if (w.submittedAtText) meta.push(`提交于 ${w.submittedAtText}`);
        if (w.questionCount != null) meta.push(`题量 ${w.questionCount}`);
        if (w.fullScore != null) meta.push(`满分 ${w.fullScore}`);
        return (
          <div key={w.id ?? w.workId} className={`detail-card ${overdue ? 'overdue' : ''}`}>
            <div className="detail-top">
              <h4>{w.title || '未命名作业'}</h4>
              <span className={`pill ${pillCls}`}>{w.statusLabel || ''}</span>
            </div>
            {meta.length ? <p className="detail-meta">{meta.join(' · ')}</p> : null}
            {w.url ? (
              <div className="detail-actions">
                <button type="button" className="row-link" onClick={() => openUrl(w.url)}>
                  <span>打开作业详情</span>
                  <HugeiconsIcon icon={ArrowUpRight01Icon} />
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function CxDiscussions({ c }: { c: any }) {
  if (c.discussionsError) return <div className="drawer-empty">讨论区读取失败：{c.discussionsError}</div>;
  const list = c.discussions || [];
  if (!list.length) return <div className="drawer-empty">这门课暂无讨论话题。</div>;
  return (
    <div className="drawer-list">
      {list.map((t: any) => {
        const neutral = !t.isTeacherTopic;
        const pill = neutral ? <span className="pill neutral">同学话题 · 不计入</span> : t.iReplied ? <span className="pill ok">我回复了</span> : <span className="pill todo">我未回复</span>;
        const mr = t.myReply;
        return (
          <div key={t.id} className="detail-card">
            <div className="detail-top">
              <h4>{t.title}</h4>
              {pill}
            </div>
            <p className="detail-meta">
              {t.author || '未知作者'} · {fmtDateTime(t.createTimeMs) || '时间未知'} · {t.replyCount ?? 0} 条回复
            </p>
            {t.contentSnippet ? <p className="detail-sub">{t.contentSnippet}</p> : null}
            {mr ? (
              <div className="my-reply blue">
                <div className="my-reply-head">
                  我的回复
                  {mr.hasAttachment ? <span>含附件</span> : null}
                  {mr.timeMs ? <span>{fmtDateTime(mr.timeMs)}</span> : null}
                </div>
                <p>{mr.text ? mr.text : mr.hasAttachment ? '（以附件形式回复）' : '（已回复）'}</p>
                {(mr.attachments || []).length ? (
                  <div className="att-list">
                    {mr.attachments.map((n: string, i: number) => (
                      <span key={i} className="att-chip">
                        {n}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function CxExams({ c }: { c: any }) {
  const exams = c.exams || [];
  const tasks = c.tasks || [];
  return (
    <>
      <div className="drawer-sec-title">考试</div>
      {c.examError ? (
        <div className="drawer-empty">考试读取失败：{c.examError}</div>
      ) : exams.length ? (
        <div className="drawer-list">
          {exams.map((x: any, i: number) => (
            <div key={i} className="detail-card">
              <h4>{x.title}</h4>
              {x.rawText ? <p className="detail-meta">{x.rawText}</p> : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="drawer-empty">{c.examText || '暂无考试'}</div>
      )}
      <div className="drawer-sec-title">课堂任务</div>
      {c.tasksError ? (
        <div className="drawer-empty">任务读取失败：{c.tasksError}</div>
      ) : tasks.length ? (
        <div className="drawer-list">
          {tasks.map((x: any, i: number) => (
            <div key={i} className="detail-card">
              <h4>{x.title || '课堂任务'}</h4>
            </div>
          ))}
        </div>
      ) : (
        <div className="drawer-empty">{c.taskText || '暂无任务'}</div>
      )}
    </>
  );
}
