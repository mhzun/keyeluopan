import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowUpRight01Icon, Clock01Icon } from '@hugeicons/core-free-icons';
import { todoActionLabel } from '@/lib/model.js';
import { countdownInfo, fmtDateTime, PLATFORM_LABEL, truncate } from '@/lib/format';

type Props = {
  t: any;
  mode?: 'ignored';
  onOpen: (url: string) => void;
  onIgnore: (key: string) => void;
  onRestore: (key: string) => void;
};

const GLYPH: Record<string, string> = { assignment: '考', discussion: '讨', classroom: '堂', announcement: '告' };

export function TodoRow({ t, mode, onOpen, onIgnore, onRestore }: Props) {
  const isIgnored = mode === 'ignored';
  const overdue = !isIgnored && !!(t.deadlineMs && t.deadlineMs < Date.now());
  const glyph = t.category === 'assignment' ? (t.platform === 'chaoxing' ? '作' : '考') : GLYPH[t.category] || '务';
  const cd = t.deadlineMs ? countdownInfo(t.deadlineMs) : null;
  const meta: string[] = [];
  if (t.courseTeacher) meta.push(t.courseTeacher);
  if (t.publisher && t.publisher !== t.courseTeacher) meta.push('发布人 ' + t.publisher);
  if (t.statusLabel) meta.push(t.statusLabel);
  if (isIgnored && t.ignoredAt) meta.push('忽略于 ' + fmtDateTime(t.ignoredAt));
  else if (t.detail) meta.push(truncate(t.detail, 90));
  const attachments = (t.attachments || []).slice(0, 4);
  const actionLabel = todoActionLabel(t);

  return (
    <article className={`todo-row ${overdue ? 'is-overdue' : ''} ${isIgnored ? 'is-ignored' : ''}`}>
      <span className={`todo-glyph ${t.category}`} aria-hidden="true">
        {glyph}
      </span>
      <div className="todo-main">
        <div className="todo-tags">
          <span className={`tag tag-plat ${t.platform}`}>
            <i className="tag-dot" />
            {PLATFORM_LABEL[t.platform] || t.platform}
          </span>
          <span className="tag tag-soft">{t.typeLabel || '任务'}</span>
          {t.courseName ? <span className="tag tag-course">{t.courseName}</span> : null}
          {isIgnored ? <span className="tag tag-gold">已忽略</span> : null}
        </div>
        <h4 className="todo-title" title={t.title}>
          {t.title || '（无标题）'}
        </h4>
        {meta.length ? <p className="todo-meta">{meta.join(' · ')}</p> : null}
        {attachments.length ? (
          <div className="att-list">
            {attachments.map((f: any, i: number) =>
              f.url ? (
                <button key={i} type="button" className="att-chip link" onClick={() => onOpen(f.url)}>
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
      <div className="todo-side">
        <div className="todo-deadline">
          {t.deadlineMs ? (
            <>
              <span className={`count-pill tone-${cd!.tone}`}>
                <HugeiconsIcon icon={Clock01Icon} />
                {cd!.text}
              </span>
              <span className="deadline-date" title={`${fmtDateTime(t.deadlineMs)} 截止`}>
                {fmtDateTime(t.deadlineMs)} 截止
              </span>
            </>
          ) : (
            <span className="count-pill tone-none">{t.category === 'announcement' ? (t.publishedMs ? fmtDateTime(t.publishedMs) : '公告') : '无截止时间'}</span>
          )}
        </div>
        <div className="todo-actions">
          {t.url && !isIgnored ? (
            <button type="button" className="row-link" onClick={() => onOpen(t.url)} title={actionLabel}>
              <span>{actionLabel}</span>
              <HugeiconsIcon icon={ArrowUpRight01Icon} />
            </button>
          ) : null}
          {isIgnored ? (
            <button type="button" className="row-ghost" onClick={() => onRestore(t.key)}>
              恢复
            </button>
          ) : (
            <button type="button" className="row-ghost" onClick={() => onIgnore(t.key)} title="忽略：不再计入待办与完成率，可在「已忽略」中恢复">
              忽略
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
