import type { CSSProperties } from 'react';
import NumberFlow from '@number-flow/react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowRight02Icon,
  ArrowUpRight01Icon,
  ClipboardCheckIcon,
  Comment01Icon,
  Megaphone01Icon,
  MessageMultiple01Icon,
  Task01Icon,
} from '@hugeicons/core-free-icons';
import { GlassCard } from '@/components/liquid-glass';
import { CompassRose, EmptyState, PlatformMark } from '@/ui/Brand';
import { Ring } from '@/ui/Ring';
import { TodoRow } from '@/ui/TodoRow';
import { useApp } from '@/lib/app-context';
import { courseProgress, dateLine, greeting, pendingKeyOf, PLATFORM_LABEL, pendingMapOf, sourceShort, truncate } from '@/lib/format';
import { courseSummary } from '@/lib/model.js';

export function OverviewView() {
  const { state, stats, goTodos, openCourse, ignoreTodo, openLogin, setView } = useApp();
  const now = Date.now();
  const pending = stats.officialTodos;
  const overdue = pending.filter((t: any) => t.deadlineMs && t.deadlineMs < now).length;
  const soon = pending.filter((t: any) => t.deadlineMs && t.deadlineMs >= now && t.deadlineMs - now <= 3 * 86400000).length;
  const ytCourses = state.platforms.yuketang?.courses || [];
  const cxCourses = state.platforms.chaoxing?.courses || [];
  const srcYt = state.sources.yuketang || {};
  const srcCx = state.sources.chaoxing || {};
  const name = state.user?.name || '同学';
  const pendingMap = pendingMapOf(stats);
  const totalCourses = ytCourses.length + cxCourses.length;

  const openUrl = (url: string) => {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };
  const shortStatus = (src: any) => (src.status === 'ok' ? '已是最新' : src.status === 'seed' ? '初始快照' : sourceShort(src));

  const cards = [
    { p: 'yuketang', tone: 'emerald', icon: ClipboardCheckIcon, label: '雨课堂 · 作业与考核', done: stats.ytAssignments.done, total: stats.ytAssignments.total, pending: stats.ytAssignments.pending },
    { p: 'yuketang', tone: 'gold', icon: Comment01Icon, label: '雨课堂 · 讨论区', done: stats.ytDiscussions.done, total: stats.ytDiscussions.total, pending: stats.ytDiscussions.pending },
    { p: 'chaoxing', tone: 'blue', icon: Task01Icon, label: '学习通 · 作业', done: stats.cxWorks.done, total: stats.cxWorks.total, pending: stats.cxWorks.pending },
    { p: 'chaoxing', tone: 'coral', icon: MessageMultiple01Icon, label: '学习通 · 教师讨论', done: stats.cxDiscussions.done, total: stats.cxDiscussions.total, pending: stats.cxDiscussions.pending },
  ];

  // 平台对照
  let ytAnnTotal = 0;
  let ytAnnRead = 0;
  let ytAnnUnread = 0;
  for (const c of ytCourses) {
    for (const a of c.announcements || []) {
      ytAnnTotal += 1;
      if (a.read === true) ytAnnRead += 1;
      else if (a.read === false) ytAnnUnread += 1;
    }
  }
  let cxPointsDone = 0;
  let cxPointsTotal = 0;
  let cxChapDone = 0;
  let cxChapTotal = 0;
  for (const c of cxCourses) {
    cxPointsDone += Number(c.pointsDone) || 0;
    cxPointsTotal += Number(c.pointsTotal) || 0;
    const sm: any = courseSummary(c);
    cxChapDone += sm.chaptersDone;
    cxChapTotal += sm.chaptersTotal;
  }
  const ytOfficialDone = stats.ytAssignments.done + stats.ytDiscussions.done;
  const ytOfficialTotal = stats.ytAssignments.total + stats.ytDiscussions.total;
  const cxOfficialDone = stats.cxWorks.done + stats.cxDiscussions.done;
  const cxOfficialTotal = stats.cxWorks.total + stats.cxDiscussions.total;

  const sorted = [
    ...cxCourses.map((c: any, i: number) => ({ c, p: 'chaoxing' as const, i })),
    ...ytCourses.map((c: any, i: number) => ({ c, p: 'yuketang' as const, i })),
  ].sort((a, b) => {
    const pa = pendingMap.get(pendingKeyOf(a.p, a.c)) || 0;
    const pb = pendingMap.get(pendingKeyOf(b.p, b.c)) || 0;
    if (pa !== pb) return pb - pa;
    return courseProgress(a.c) - courseProgress(b.c);
  });
  const topCourses = sorted.slice(0, 8);

  const cmpRow = (k: string, done: number, total: number, tone: string) => {
    const pct = total ? Math.round((done / total) * 100) : 100;
    return (
      <div className="cmp-row" key={k}>
        <span className="cmp-k">{k}</span>
        <div className={`bar thin tone-${tone}`}>
          <i style={{ width: `${pct}%` }} />
        </div>
        <span className="cmp-v">
          {done}
          <em>/{total}</em>
        </span>
      </div>
    );
  };

  const sub = pending.length ? (
    <>
      两平台共 <b>{stats.officialTotal}</b> 项官方学习任务，已完成 <b>{stats.officialDone}</b> 项，还有 <b className="c-coral">{pending.length}</b> 项待处理
      {overdue ? (
        <>
          ，其中 <b className="c-coral">{overdue}</b> 项已过截止
        </>
      ) : null}
      {soon ? (
        <>
          ，<b className="c-gold">{soon}</b> 项将在 3 天内截止
        </>
      ) : null}
      。
    </>
  ) : stats.officialTotal ? (
    <>两平台共 {stats.officialTotal} 项官方学习任务，已全部完成，干得漂亮。</>
  ) : (
    <>还没有官方任务数据，点击右上角「同步数据」读取两平台最新进度。</>
  );

  return (
    <div className="view-enter">
      {/* ---------- 主视觉 ---------- */}
      <section className="hero-stage">
        <GlassCard live tint={0.3} blur={3} className="hero-card">
          <div className="hero-bg" aria-hidden="true">
            <span className="hero-blob b1" />
            <span className="hero-blob b2" />
            <span className="hero-blob b3" />
            <span className="hero-blob b4" />
            <CompassRose className="hero-compass" />
          </div>
          <div className="hero-main">
            <div className="hero-copy">
              <p className="hero-date">
                <span className="hero-live-dot" />
                {dateLine(now)}
              </p>
              <h2 className="hero-greeting">
                {greeting(now)}，<em>{name}</em>
              </h2>
              <p className="hero-sub">{sub}</p>
              <div className="hero-chips">
                <span className="hero-chip yt">
                  <i />
                  雨课堂 · {ytCourses.length} 门 · {shortStatus(srcYt)}
                </span>
                <span className="hero-chip cx">
                  <i />
                  学习通 · {cxCourses.length} 门 · {shortStatus(srcCx)}
                </span>
                {stats.classroomTodos.length ? (
                  <button type="button" className="hero-chip alert" onClick={() => goTodos('yuketang', 'classroom')}>
                    课堂未签到 {stats.classroomTodos.length}
                  </button>
                ) : null}
                {stats.announcements.hints ? <span className="hero-chip alert">公告含行动要求 {stats.announcements.hints}</span> : null}
                {srcYt.status === 'login_required' || srcCx.status === 'login_required' ? (
                  <button type="button" className="hero-chip login" onClick={() => openLogin(srcYt.status === 'login_required' ? 'yuketang' : 'chaoxing')}>
                    登录态失效 · 去扫码
                  </button>
                ) : null}
              </div>
            </div>

            <div className="hero-ring-wrap">
              <Ring pct={stats.officialRate} size={178} stroke={11} ticks className="hero-ring">
                <div className="hero-ring-value">
                  <NumberFlow value={stats.officialRate} locales="zh-CN" />
                  <small>%</small>
                </div>
                <span className="hero-ring-label">官方完成率</span>
              </Ring>
              <p className="hero-ring-foot">
                已完成 {stats.officialDone} / {stats.officialTotal} 项
              </p>
            </div>
          </div>

          <div className="hero-metrics">
            <div className="hero-metric">
              <span>官方待办</span>
              <b>
                <NumberFlow value={pending.length} locales="zh-CN" />
              </b>
            </div>
            <div className={`hero-metric ${overdue ? 'is-alert' : ''}`}>
              <span>已过截止</span>
              <b>
                <NumberFlow value={overdue} locales="zh-CN" />
              </b>
            </div>
            <div className="hero-metric">
              <span>课堂未签到</span>
              <b>
                <NumberFlow value={stats.classroomTodos.length} locales="zh-CN" />
              </b>
            </div>
            <div className="hero-metric">
              <span>公告提醒</span>
              <b>
                <NumberFlow value={stats.announcementTodos.length} locales="zh-CN" />
              </b>
            </div>
          </div>
        </GlassCard>
      </section>

      {/* ---------- 四张统计卡 ---------- */}
      <section className="stat-grid stagger" aria-label="完成情况统计">
        {cards.map((c, idx) => {
          const pct = c.total ? Math.round((c.done / c.total) * 100) : 100;
          const Icon = c.icon;
          return (
            <button
              key={c.label}
              type="button"
              className={`stat-card tone-${c.tone}`}
              style={{ '--i': idx, '--bar-delay': `${0.15 + idx * 0.08}s` } as CSSProperties}
              onClick={() => goTodos(c.p as any)}
            >
              <div className="stat-top">
                <span className="stat-icon">
                  <HugeiconsIcon icon={Icon} />
                </span>
                <span className="stat-label">{c.label}</span>
              </div>
              <div className="stat-value">
                <div className="stat-num">
                  <b>
                    <NumberFlow value={c.done} locales="zh-CN" />
                  </b>
                  <span>/ {c.total} 已完成</span>
                </div>
                <span className="stat-pct">
                  <NumberFlow value={pct} locales="zh-CN" />
                  <small>%</small>
                </span>
              </div>
              <div className="bar">
                <i style={{ width: `${pct}%` }} />
              </div>
              <div className="stat-foot">
                <span className={c.pending ? 'pending' : 'done-all'}>
                  <i />
                  {c.pending ? `待处理 ${c.pending} 项` : '全部完成'}
                </span>
                <span className="stat-go">
                  查看待办
                  <HugeiconsIcon icon={ArrowRight02Icon} />
                </span>
              </div>
            </button>
          );
        })}
      </section>

      {/* ---------- 优先处理 + 平台对照 ---------- */}
      <section className="overview-grid">
        <div className="panel priority-panel" style={{ '--i': 4 } as CSSProperties}>
          <div className="panel-head">
            <div>
              <h3 className="panel-title">
                <span className="title-dot" />
                优先处理
              </h3>
              <p className="panel-sub">按截止时间排序的官方待办 · 作业 / 考核 / 教师讨论</p>
            </div>
            <button type="button" className="panel-link" onClick={() => goTodos('all')}>
              全部 {pending.length} 项
              <HugeiconsIcon icon={ArrowRight02Icon} />
            </button>
          </div>
          {pending.length ? (
            <div className="todo-list">
              {pending.slice(0, 5).map((t: any) => (
                <TodoRow key={t.key} t={t} onOpen={openUrl} onIgnore={(k) => ignoreTodo(k)} onRestore={(k) => ignoreTodo(k, true)} />
              ))}
            </div>
          ) : (
            <EmptyState title="官方待办已清空" text="两平台的作业、考核与教师讨论都已完成。" />
          )}
          {pending.length > 5 ? (
            <p className="more-note">
              还有 {pending.length - 5} 项待办未展示，
              <button type="button" className="link-btn" onClick={() => goTodos('all')}>
                去待办清单查看
              </button>
            </p>
          ) : null}
        </div>

        <div className="panel compare-panel" style={{ '--i': 5 } as CSSProperties}>
          <div className="panel-head">
            <div>
              <h3 className="panel-title">
                <span className="title-dot gold" />
                平台对照
              </h3>
              <p className="panel-sub">官方任务完成情况与课程过程数据</p>
            </div>
          </div>

          <div className="cmp-block">
            <div className="cmp-head">
              <div className="cmp-platform">
                <PlatformMark platform="yuketang" size="md" />
                <div>
                  <h4>雨课堂</h4>
                  <span>{ytCourses.length} 门课程</span>
                </div>
              </div>
              <span className="cmp-total">
                官方任务 <b>{ytOfficialDone}</b>/{ytOfficialTotal}
              </span>
            </div>
            {cmpRow('作业与考核', stats.ytAssignments.done, stats.ytAssignments.total, 'emerald')}
            {cmpRow('讨论区', stats.ytDiscussions.done, stats.ytDiscussions.total, 'emerald')}
            {cmpRow('课堂活动', stats.classrooms.done, stats.classrooms.total, 'gold')}
            {cmpRow('公告已读', ytAnnRead, ytAnnTotal, 'blue')}
            <p className="cmp-note">
              公告共 {ytAnnTotal} 条（{ytAnnUnread} 条未读），其中 {stats.announcements.hints} 条正文提到了具体任务。
            </p>
          </div>

          <div className="cmp-block">
            <div className="cmp-head">
              <div className="cmp-platform">
                <PlatformMark platform="chaoxing" size="md" />
                <div>
                  <h4>学习通</h4>
                  <span>{cxCourses.length} 门课程</span>
                </div>
              </div>
              <span className="cmp-total">
                官方任务 <b>{cxOfficialDone}</b>/{cxOfficialTotal}
              </span>
            </div>
            {cmpRow('作业', stats.cxWorks.done, stats.cxWorks.total, 'blue')}
            {cmpRow('教师讨论', stats.cxDiscussions.done, stats.cxDiscussions.total, 'blue')}
            {cmpRow('章节完成', cxChapDone, cxChapTotal, 'emerald')}
            {cmpRow('任务点', cxPointsDone, cxPointsTotal, 'gold')}
            <p className="cmp-note">
              讨论共 {stats.cxDiscussions.total + stats.cxStudentTopics} 条，其中教师话题 {stats.cxDiscussions.total} 条计为官方任务，同学话题 {stats.cxStudentTopics} 条不计入。
            </p>
          </div>
        </div>
      </section>

      {/* ---------- 公告提醒 ---------- */}
      {stats.announcementTodos.length ? (
        <section className="notice-strip" style={{ '--i': 6 } as CSSProperties}>
          <span className="notice-icon" aria-hidden="true">
            <HugeiconsIcon icon={Megaphone01Icon} />
          </span>
          <div className="notice-main">
            <div className="notice-head">
              <strong>公告里提到的任务</strong>
              <span>仅作提醒，不计入完成率</span>
            </div>
            {stats.announcementTodos.map((t: any) => (
              <p key={t.key} className="notice-line">
                <b>{t.courseName}</b>
                <span className="notice-sep">·</span>
                <strong>{t.title}</strong>
                <span className="notice-text">{truncate(t.detail, 96)}</span>
              </p>
            ))}
          </div>
          {stats.announcementTodos[0]?.url ? (
            <button type="button" className="row-link" onClick={() => openUrl(stats.announcementTodos[0].url)}>
              <span>查看公告</span>
              <HugeiconsIcon icon={ArrowUpRight01Icon} />
            </button>
          ) : null}
        </section>
      ) : null}

      {/* ---------- 课程进度 ---------- */}
      <section className="panel courses-preview" style={{ '--i': 7 } as CSSProperties}>
        <div className="panel-head">
          <div>
            <h3 className="panel-title">
              <span className="title-dot" />
              课程进度
            </h3>
            <p className="panel-sub">有待办的课程排在前面 · 共 {totalCourses} 门课程</p>
          </div>
          <button type="button" className="panel-link" onClick={() => setView('courses')}>
            全部课程
            <HugeiconsIcon icon={ArrowRight02Icon} />
          </button>
        </div>
        {topCourses.length ? (
          <div className="mini-course-grid">
            {topCourses.map(({ c, p }) => {
              const pct = courseProgress(c);
              const count = pendingMap.get(pendingKeyOf(p, c)) || 0;
              const note = p === 'yuketang' ? (c.unitTotal ? `任务点 ${c.unitDone}/${c.unitTotal}` : `得分 ${c.score ?? 0}`) : `任务点 ${c.pointsDone ?? '—'}/${c.pointsTotal ?? '—'}`;
              return (
                <button key={c.id} type="button" className={`mini-course tone-${p === 'yuketang' ? 'emerald' : 'blue'}`} onClick={() => openCourse(c.id)}>
                  <div className="mini-top">
                    <span className={`tag tag-plat ${p}`}>
                      <i className="tag-dot" />
                      {PLATFORM_LABEL[p]}
                    </span>
                    {count ? <span className="pending-chip">待办 {count}</span> : <span className="pending-chip zero">无待办</span>}
                  </div>
                  <h4 title={c.name}>{c.name}</h4>
                  <p>
                    {c.teacher || '教师未标注'}
                    {c.className ? ` · ${c.className}` : ''}
                  </p>
                  <div className="bar thin">
                    <i style={{ width: `${pct}%` }} />
                  </div>
                  <div className="mini-foot">
                    <span>
                      进度 <b>{pct}%</b>
                    </span>
                    <span>{note}</span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <EmptyState title="暂无课程" text="同步数据后这里会显示两平台的课程进度。" />
        )}
      </section>

      {stats.warnings.length ? (
        <section className="panel warn-panel">
          <div className="panel-head">
            <div>
              <h3 className="panel-title">
                <span className="title-dot gold" />
                部分数据读取不完整（{stats.warnings.length} 项提示）
              </h3>
            </div>
          </div>
          <ul className="warn-list">
            {stats.warnings.slice(0, 6).map((w: any, i: number) => (
              <li key={i}>
                {typeof w === 'string' ? w : `${w.course || ''}${w.course ? '：' : ''}${w.message || ''}`}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
