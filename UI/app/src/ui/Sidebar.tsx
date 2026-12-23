import type { CSSProperties } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Book02Icon, ChevronRightIcon, Comment01Icon, Home01Icon, Settings02Icon, Shield01Icon, Task01Icon } from '@hugeicons/core-free-icons';
import { BrandMark, PlatformMark } from '@/ui/Brand';
import { useApp, type ViewId } from '@/lib/app-context';
import { fmtShort, sourceShort, truncate } from '@/lib/format';

const NAV: { id: ViewId; label: string; icon: any }[] = [
  { id: 'overview', label: '总览', icon: Home01Icon },
  { id: 'todos', label: '待办清单', icon: Task01Icon },
  { id: 'courses', label: '我的课程', icon: Book02Icon },
  { id: 'insights', label: '讨论与公告', icon: Comment01Icon },
  { id: 'settings', label: '设置', icon: Settings02Icon },
];

export function Sidebar() {
  const { state, stats, view, setView, syncBusy, syncLive, openLogin } = useApp();
  const activeIndex = Math.max(0, NAV.findIndex((n) => n.id === view));
  const srcYt = state.sources?.yuketang || {};
  const srcCx = state.sources?.chaoxing || {};
  const running = syncBusy || !!state.syncStatus?.running;
  const statuses = [srcYt.status, srcCx.status];

  let tone = 'seed';
  let title = '初始快照';
  let desc = `数据采集于 ${fmtShort(state.seededAt)}`;
  if (running) {
    tone = 'running';
    title = '正在同步…';
    // 实时进度：后端每抓完一门课就推一次事件，这里拼成「雨课堂 5/16 · 课程名」
    const parts: string[] = [];
    for (const p of ['yuketang', 'chaoxing'] as const) {
      const lp = syncLive[p];
      if (!lp || lp.phase === 'done' || lp.total <= 0) continue;
      const name = p === 'yuketang' ? '雨课堂' : '学习通';
      if (lp.phase === 'ann') {
        parts.push(`${name} 公告 ${lp.done}/${lp.total}`);
      } else {
        const tail = lp.course ? ` · ${truncate(lp.course, 10)}` : '';
        parts.push(`${name} ${lp.done}/${lp.total}${tail}`);
      }
    }
    desc = parts.length ? parts.join('；') : '正在读取平台最新数据…';
  } else if (statuses.includes('login_required')) {
    tone = 'warn';
    title = '需要重新登录';
    desc = `${[srcYt.status === 'login_required' ? '雨课堂' : '', srcCx.status === 'login_required' ? '学习通' : ''].filter(Boolean).join(' / ')} 登录已失效`;
  } else if (statuses.includes('error')) {
    tone = 'error';
    title = '部分平台同步失败';
    desc = '保留上次成功数据，可重试同步';
  } else if (statuses.every((s) => s === 'ok')) {
    tone = 'ok';
    title = '已是最新';
    desc = `上次同步 ${fmtShort(state.syncedAt)} · 两平台均成功`;
  } else if (statuses.includes('partial')) {
    tone = 'warn';
    title = '已同步（有提示）';
    desc = `上次同步 ${fmtShort(state.syncedAt)}`;
  } else if (!statuses.every((s) => s === 'seed')) {
    title = '部分为初始快照';
    desc = `雨课堂 ${sourceShort(srcYt)} · 学习通 ${sourceShort(srcCx)}`;
  }

  const totalCourses = stats.courses.yuketang + stats.courses.chaoxing;
  const name = state.user?.name || '同学';
  const initial = name.slice(0, 1);

  return (
    <aside className="sidebar" aria-label="侧边导航">
      <div className="sidebar-top">
        <button type="button" className="brand" onClick={() => setView('overview')} aria-label="课业罗盘 首页">
          <BrandMark size={44} />
          <span className="brand-text">
            <strong>课业罗盘</strong>
            <span>HOMEWORK COMPASS</span>
          </span>
        </button>

        <div className="nav-label">工作台</div>
        <nav className="nav" style={{ '--nav-index': activeIndex } as CSSProperties} aria-label="主导航">
          <span className="nav-indicator" aria-hidden="true" />
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${active ? 'is-active' : ''}`}
                onClick={() => setView(item.id)}
                aria-current={active ? 'page' : undefined}
              >
                <span className="nav-ico">
                  <HugeiconsIcon icon={Icon} />
                </span>
                <span className="nav-text">{item.label}</span>
                {item.id === 'todos' ? (
                  <span className={`nav-badge ${stats.officialPending ? '' : 'is-zero'}`}>{stats.officialPending}</span>
                ) : null}
                {item.id === 'courses' ? <span className="nav-count">{totalCourses}</span> : null}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="sidebar-bottom">
        <div className={`sync-card tone-${tone}`}>
          <div className="sync-head">
            <span className={`pulse-dot ${tone}`} aria-hidden="true" />
            <strong>{title}</strong>
            {running ? null : <span className="sync-time">{fmtShort(state.syncedAt)}</span>}
          </div>
          <p className="sync-desc">{desc}</p>
          <div className="sync-platforms">
            <button type="button" className="sync-plat" onClick={() => openLogin('yuketang')} title="查看雨课堂连接">
              <PlatformMark platform="yuketang" size="sm" />
              <span className="sync-plat-name">雨课堂</span>
              <span className="sync-plat-meta">{stats.courses.yuketang} 门</span>
              <i className={`mini-dot ${srcYt.status === 'ok' ? 'ok' : srcYt.status === 'seed' ? 'seed' : 'warn'}`} />
            </button>
            <button type="button" className="sync-plat" onClick={() => openLogin('chaoxing')} title="查看学习通连接">
              <PlatformMark platform="chaoxing" size="sm" />
              <span className="sync-plat-name">学习通</span>
              <span className="sync-plat-meta">{stats.courses.chaoxing} 门</span>
              <i className={`mini-dot ${srcCx.status === 'ok' ? 'ok' : srcCx.status === 'seed' ? 'seed' : 'warn'}`} />
            </button>
          </div>
        </div>

        <button type="button" className="user-card" onClick={() => openLogin()} aria-label="账号与平台连接">
          <span className="user-avatar">{initial}</span>
          <span className="user-text">
            <strong>{name}</strong>
            <span>{state.user?.schoolNumber || '本机账号'}</span>
          </span>
          <span className="user-shield" title="数据仅保存在本机">
            <HugeiconsIcon icon={Shield01Icon} />
          </span>
          <HugeiconsIcon icon={ChevronRightIcon} className="user-chev" />
        </button>
      </div>
    </aside>
  );
}
