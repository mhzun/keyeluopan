import type { CSSProperties } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowUpRight01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons';
import { GlassTabs } from '@/components/liquid-glass';
import { EmptyState } from '@/ui/Brand';
import { useApp, type PlatformFilter } from '@/lib/app-context';
import { buildAnnouncements, buildDiscussions } from '@/lib/derive';
import { fmtDateTime, PLATFORM_LABEL, truncate } from '@/lib/format';

export function InsightsView() {
  const { state, ui, setUi } = useApp();
  const q = ui.query.trim().toLowerCase();
  const pf = ui.platform;

  const discussions = buildDiscussions(state).filter((d) => pf === 'all' || d.platform === pf).filter((d) => !q || d.search.includes(q));
  const rankOf = (d: any) => (d.neutral ? 2 : d.done ? 1 : 0);
  discussions.sort((a, b) => rankOf(a) - rankOf(b) || b.time - a.time);
  const dPending = discussions.filter((d) => !d.neutral && !d.done).length;
  const dDone = discussions.filter((d) => !d.neutral && d.done).length;
  const dNeutral = discussions.filter((d) => d.neutral).length;

  const announcements = buildAnnouncements(state)
    .filter((x) => pf === 'all' || x.platform === pf)
    .filter((x) => !q || x.search.includes(q))
    .sort((a, b) => (b.a.publishTimeMs || 0) - (a.a.publishTimeMs || 0));

  const filtered = pf !== 'all' || !!q;
  const openUrl = (url: string) => {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="view-enter">
      <div className="view-toolbar">
        <div className="tabs-scroll">
          <GlassTabs<PlatformFilter>
            aria-label="平台筛选"
            size="md"
            value={pf}
            onValueChange={(v) => setUi({ platform: v })}
            highlightClassName="bg-white dark:bg-[#2f6a58]"
            options={[
              { value: 'all', label: '全部平台' },
              { value: 'yuketang', label: '雨课堂' },
              { value: 'chaoxing', label: '学习通' },
            ]}
          />
        </div>
        <div className="toolbar-right">
          <span className="result-summary">
            {pf !== 'all' ? `${PLATFORM_LABEL[pf]} · ` : ''}
            {q ? `“${ui.query.trim()}” · ` : ''}讨论 <b>{discussions.length}</b> 条 · 公告 <b>{announcements.length}</b> 条
          </span>
          {filtered ? (
            <button type="button" className="link-btn" onClick={() => setUi({ query: '', platform: 'all' })}>
              清除筛选
            </button>
          ) : null}
        </div>
      </div>

      <p className="view-note">
        <HugeiconsIcon icon={InformationCircleIcon} />
        <span>雨课堂讨论看「我是否评论」，学习通教师话题看「我是否回复」；同学发起的话题不计入官方待办。公告已读状态按平台「已读用户列表」判定。</span>
      </p>

      <div className="insights-layout">
        <section className="insights-main" aria-label="讨论区">
          <div className="section-head">
            <h2>讨论区</h2>
            <span className="rule" />
            <span className="cnt">
              共 {discussions.length} 条 · 待完成 {dPending} 条
            </span>
          </div>

          {discussions.length ? (
            <div className="insight-grid stagger" key={`${pf}-${ui.query}`}>
              {discussions.map((d, idx) => {
                const t: any = d.t;
                const cls = d.neutral ? 'neutral' : d.done ? 'done' : 'pending';
                const pill = d.neutral ? (
                  <span className="pill neutral">同学话题 · 不计入</span>
                ) : d.done ? (
                  <span className="pill ok">{d.doneLabel}</span>
                ) : (
                  <span className="pill todo">{d.pendingLabel}</span>
                );
                const meta: string[] = [];
                if (d.author) meta.push('发布人 ' + d.author);
                meta.push(t.createTimeMs || t.publishTimeMs ? fmtDateTime(t.createTimeMs || t.publishTimeMs) : '时间未知');
                meta.push(`${t.replyCount ?? t.commentCount ?? 0} 条回复`);

                return (
                  <article key={`${d.platform}-${d.course.id}-${t.id}`} className={`insight-card ${cls} stagger-item`} style={{ '--i': Math.min(idx, 8) } as CSSProperties}>
                    <div className="insight-tags">
                      <span className={`tag tag-plat ${d.platform}`}>
                        <i className="tag-dot" />
                        {PLATFORM_LABEL[d.platform]}
                      </span>
                      <span className="tag tag-course" title={d.course.name}>
                        {d.course.name}
                      </span>
                      {pill}
                    </div>
                    <h4 className="insight-title">{t.title || '（无标题话题）'}</h4>
                    <p className="insight-meta">{meta.join(' · ')}</p>
                    {t.contentSnippet ? <p className="insight-text">{truncate(t.contentSnippet, 150)}</p> : null}

                    {d.platform === 'yuketang' && (t.myComments || []).length
                      ? t.myComments.map((m: any, i: number) => (
                          <div key={i} className="my-reply">
                            <div className="my-reply-head">
                              我的评论
                              {m.score != null ? <span>得分 {m.score}</span> : null}
                              {m.timeMs ? <span>{fmtDateTime(m.timeMs)}</span> : null}
                            </div>
                            {m.text ? <p>{m.text}</p> : null}
                          </div>
                        ))
                      : null}

                    {d.platform === 'chaoxing' && t.myReply ? (
                      <div className="my-reply blue">
                        <div className="my-reply-head">
                          我的回复
                          {t.myReply.hasAttachment ? <span>含附件</span> : null}
                          {t.myReply.timeMs ? <span>{fmtDateTime(t.myReply.timeMs)}</span> : null}
                        </div>
                        <p>{t.myReply.text ? t.myReply.text : t.myReply.hasAttachment ? '（以附件形式回复）' : '（已回复）'}</p>
                        {(t.myReply.attachments || []).length ? (
                          <div className="att-list">
                            {t.myReply.attachments.map((n: string, i: number) => (
                              <span key={i} className="att-chip">
                                {n}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {cls === 'pending' && t.url ? (
                      <div className="insight-foot">
                        <button type="button" className="row-link" onClick={() => openUrl(t.url)}>
                          <span>{d.platform === 'yuketang' ? '去讨论区评论' : '去讨论区回复'}</span>
                          <HugeiconsIcon icon={ArrowUpRight01Icon} />
                        </button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="panel empty-panel">
              <EmptyState title="没有匹配的讨论话题" text={q || pf !== 'all' ? '试试清除筛选或更换关键词。' : '同步数据后这里会展示两平台的讨论话题与我的评论 / 回复。'} />
            </div>
          )}
        </section>

        <aside className="insights-rail">
          <div className="panel rail-panel">
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot gold" />
                  公告栏
                </h3>
                <p className="panel-sub">共 {announcements.length} 条 · 含行动要求 {announcements.filter((x) => x.hint).length} 条</p>
              </div>
            </div>

            {announcements.length ? (
              <div className="announcement-list">
                {announcements.map(({ course, a, hint }, idx) => {
                  const readPill = a.read === true ? <span className="pill ok">已读</span> : a.read === false ? <span className="pill todo">未读</span> : <span className="pill neutral">已读状态未知</span>;
                  const meta: string[] = [];
                  if (a.publisher) meta.push('发布人 ' + a.publisher);
                  if (a.publishTimeMs) meta.push(fmtDateTime(a.publishTimeMs));
                  if (a.readCount) meta.push(`${a.readCount} 人已读`);
                  const atts = a.attachments || [];
                  return (
                    <article key={`${course.id}-${a.id ?? idx}`} className="announcement-card">
                      <div className="insight-tags">
                        <span className="tag tag-plat yuketang">
                          <i className="tag-dot" />
                          雨课堂
                        </span>
                        <span className="tag tag-course" title={course.name}>
                          {course.name}
                        </span>
                        {readPill}
                      </div>
                      <h4 className="insight-title">{a.title || '（无标题公告）'}</h4>
                      {meta.length ? <p className="insight-meta">{meta.join(' · ')}</p> : null}
                      {a.text ? <p className="insight-text">{a.text}</p> : null}
                      {hint ? (
                        <div className="hint-badge">
                          <i />
                          含行动要求 · 已同步到「公告提醒」
                        </div>
                      ) : null}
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
                    </article>
                  );
                })}
              </div>
            ) : (
              <p className="rail-empty">
                {pf === 'chaoxing' ? '学习通课程暂未接入公告数据源，切换到「全部平台」或「雨课堂」可查看雨课堂公告。' : '没有匹配的公告，试试清除筛选或更换关键词。'}
              </p>
            )}
          </div>

          <div className="panel rail-panel">
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot" />
                  参与进度
                </h3>
                <p className="panel-sub">{pf === 'all' ? '当前全部讨论' : `${PLATFORM_LABEL[pf]}讨论`}</p>
              </div>
            </div>
            <div className="rail-stats">
              <div className="tone-coral">
                <b>{dPending}</b>
                <span>待我参与</span>
              </div>
              <div className="tone-emerald">
                <b>{dDone}</b>
                <span>已参与</span>
              </div>
              <div className="tone-blue">
                <b>{dNeutral}</b>
                <span>同学话题</span>
              </div>
            </div>
            <p className="cmp-note">教师话题与雨课堂讨论计入官方完成率；同学话题只作浏览，不计入待办。</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
