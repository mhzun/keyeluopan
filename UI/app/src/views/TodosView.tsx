import type { CSSProperties } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { InformationCircleIcon } from '@hugeicons/core-free-icons';
import { GlassTabs } from '@/components/liquid-glass';
import { EmptyState } from '@/ui/Brand';
import { TodoRow } from '@/ui/TodoRow';
import { useApp, type TodoTab } from '@/lib/app-context';
import { PLATFORM_LABEL } from '@/lib/format';

const HINTS: Record<TodoTab, string> = {
  official: '作业、考核与教师讨论，计入完成率统计；已过截止但仍未完成的任务也会保留在这里。',
  classroom: '雨课堂课堂活动未签到（签到、课堂练习等），不计入官方完成率，但可能影响平时分。',
  announcement: '公告正文中提到「上传 / 提交 / 截止」等行动要求的条目，仅作提醒，不计入完成率。',
  ignored: '被忽略的任务不再计入待办清单与完成率分母；点「恢复」可随时放回待办。',
};

export function TodosView() {
  const { stats, ui, setUi, ignoreTodo } = useApp();
  const all = stats.todos;
  const tabs: { id: TodoTab; label: string; count: number }[] = [
    { id: 'official', label: '官方待办', count: all.official.length },
    { id: 'classroom', label: '课堂活动', count: all.classroom.length },
    { id: 'announcement', label: '公告提醒', count: all.announcements.length },
    { id: 'ignored', label: '已忽略', count: all.ignored.length },
  ];
  const cur = tabs.find((x) => x.id === ui.todoTab) || tabs[0];

  let list: any[] =
    cur.id === 'official'
      ? all.official.slice()
      : cur.id === 'classroom'
        ? all.classroom.slice()
        : cur.id === 'announcement'
          ? all.announcements.slice()
          : all.ignored.slice();
  if (cur.id === 'announcement') list.sort((a, b) => (b.publishedMs || 0) - (a.publishedMs || 0));
  if (cur.id === 'ignored') list.sort((a, b) => (b.ignoredAt || 0) - (a.ignoredAt || 0));
  if (ui.platform !== 'all') list = list.filter((x) => x.platform === ui.platform);
  const q = ui.query.trim().toLowerCase();
  if (q) {
    list = list.filter((x) =>
      [x.title, x.courseName, x.courseTeacher, x.typeLabel, x.statusLabel, x.detail, x.publisher]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }
  const filtered = ui.platform !== 'all' || !!q;

  const emptyTitle = filtered
    ? '没有符合条件的待办'
    : cur.id === 'official'
      ? '官方待办已清空'
      : cur.id === 'classroom'
        ? '没有待签到的课堂活动'
        : cur.id === 'ignored'
          ? '没有已忽略的任务'
          : '公告里没有发现需要行动的任务';
  const emptyText = filtered
    ? '试试更换关键词，或清除平台筛选。'
    : cur.id === 'official'
      ? '两平台的作业、考核与教师讨论都已完成，保持住。'
      : cur.id === 'classroom'
        ? '雨课堂课堂活动均已签到，或当前账号暂无课堂活动记录。'
        : cur.id === 'ignored'
          ? '在任意待办行点「忽略」后，任务会收进这里，同时从完成率分母中剔除。'
          : '公告正文未出现「上传 / 提交 / 截止」等关键词，可到「讨论与公告」查看全部公告。';

  const openUrl = (url: string) => {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="view-enter">
      <div className="view-toolbar">
        <div className="tabs-scroll">
          <GlassTabs<TodoTab>
            aria-label="待办分类"
            size="md"
            value={cur.id}
            onValueChange={(v) => setUi({ todoTab: v })}
            highlightClassName="bg-white dark:bg-[#2f6a58]"
            options={tabs.map((tb) => ({
              value: tb.id,
              label: (
                <span className="tab-label">
                  {tb.label}
                  <span className="tab-count">{tb.count}</span>
                </span>
              ),
            }))}
          />
        </div>
        <div className="toolbar-right">
          <span className="result-summary">
            {ui.platform !== 'all' ? `${PLATFORM_LABEL[ui.platform]} · ` : ''}
            {q ? `“${ui.query.trim()}” · ` : ''}共 <b>{list.length}</b> 项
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
        <span>{HINTS[cur.id]}</span>
      </p>

      {list.length ? (
        <div className="todo-list todo-list-full stagger" key={`${cur.id}-${ui.platform}-${ui.query}`}>
          {list.map((t, i) => (
            <div key={t.key} className="stagger-item" style={{ '--i': Math.min(i, 8) } as CSSProperties}>
              <TodoRow t={t} mode={cur.id === 'ignored' ? 'ignored' : undefined} onOpen={openUrl} onIgnore={(k) => ignoreTodo(k)} onRestore={(k) => ignoreTodo(k, true)} />
            </div>
          ))}
        </div>
      ) : (
        <div className="panel empty-panel">
          <EmptyState title={emptyTitle} text={emptyText} />
        </div>
      )}
    </div>
  );
}
