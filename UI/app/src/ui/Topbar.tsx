import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Cancel01Icon,
  Download01Icon,
  FileExportIcon,
  Moon02Icon,
  MoreHorizontalIcon,
  Notification03Icon,
  RefreshIcon,
  Search01Icon,
  Settings02Icon,
  Sun03Icon,
} from '@hugeicons/core-free-icons';
import { GlassActionButton, GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from '@/components/liquid-glass';
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
  GlassDropdownMenuTrigger,
} from '@/components/liquid-glass/glass-dropdown-menu';
import { GlassPopover, GlassPopoverClose, GlassPopoverContent, GlassPopoverTitle, GlassPopoverTrigger } from '@/components/liquid-glass/glass-popover';
import { VIEW_META, useApp } from '@/lib/app-context';
import { countdownInfo, fmtShort, truncate } from '@/lib/format';

function useResolvedTheme() {
  const { state } = useApp();
  const pref = state.settings?.theme || 'dark';
  const [resolved, setResolved] = useState<'light' | 'dark'>(() => (document.documentElement.dataset.theme as 'light' | 'dark') || 'dark');
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => setResolved(pref === 'system' ? (mq.matches ? 'dark' : 'light') : (pref as 'light' | 'dark'));
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [pref]);
  return resolved;
}

export function Topbar() {
  const { state, stats, view, ui, setUi, setView, updateSettings, runSync, exportJson, exportCsv } = useApp();
  const meta = VIEW_META[view];
  const resolved = useResolvedTheme();
  const inputRef = useRef<HTMLInputElement>(null);
  const showSearch = view === 'todos' || view === 'courses' || view === 'insights';
  const pending = stats.officialTodos;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (e.key === '/' && !typing && showSearch) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSearch]);

  const toggleTheme = () => updateSettings({ theme: resolved === 'dark' ? 'light' : 'dark' });

  return (
    <header className="topbar">
      <div className="topbar-title">
        <p className="topbar-eyebrow">{meta.eyebrow}</p>
        <h1>{meta.title}</h1>
      </div>

      <div className="topbar-actions">
        {showSearch ? (
          <label className={`topbar-search ${ui.query ? 'has-value' : ''}`}>
            <HugeiconsIcon icon={Search01Icon} className="search-ico" />
            <input
              ref={inputRef}
              type="text"
              value={ui.query}
              onChange={(e) => setUi({ query: e.target.value })}
              placeholder={meta.placeholder}
              aria-label={meta.placeholder || '搜索'}
              autoComplete="off"
              spellCheck={false}
            />
            {ui.query ? (
              <button type="button" className="search-clear" onClick={() => { setUi({ query: '' }); inputRef.current?.focus(); }} aria-label="清除搜索">
                <HugeiconsIcon icon={Cancel01Icon} />
              </button>
            ) : (
              <kbd className="search-kbd">/</kbd>
            )}
          </label>
        ) : null}

        <GlassPopover>
          <GlassPopoverTrigger aria-label="待办提醒" className="relative w-12 !px-0 bg-white/85 text-ink dark:bg-white/10 dark:text-white">
            <HugeiconsIcon icon={Notification03Icon} />
            {pending.length ? <span className="bell-dot" aria-hidden="true" /> : null}
          </GlassPopoverTrigger>
          <GlassPopoverContent over="edge" side="bottom" align="end" sideOffset={10} className="w-[21rem]">
            <GlassPopoverTitle>待办提醒</GlassPopoverTitle>
            <div className="pop-list">
              {pending.slice(0, 3).map((t: any) => {
                const cd = t.deadlineMs ? countdownInfo(t.deadlineMs) : null;
                return (
                  <div key={t.key} className="pop-item">
                    <span className={`pop-dot ${cd?.overdue ? 'danger' : cd ? cd.tone : 'none'}`} />
                    <div className="pop-item-text">
                      <strong>{truncate(t.title, 22)}</strong>
                      <span>
                        {t.courseName} · {cd ? cd.text : t.statusLabel}
                      </span>
                    </div>
                  </div>
                );
              })}
              {!pending.length ? <p className="pop-empty">官方待办已全部清空，保持住。</p> : null}
            </div>
            <GlassPopoverClose variant="solid" onClick={() => setView('todos')}>
              {pending.length ? `查看全部 ${pending.length} 项待办` : '去待办清单'}
            </GlassPopoverClose>
          </GlassPopoverContent>
        </GlassPopover>

        <GlassDropdownMenu>
          <GlassButtonGroup aria-label="快捷操作" size="lg" material="clear" tint={0.25} className="text-neutral-900">
            <GlassButtonGroupItem aria-label={resolved === 'dark' ? '切换到浅色模式' : '切换到深色模式'} onClick={toggleTheme}>
              <HugeiconsIcon icon={resolved === 'dark' ? Sun03Icon : Moon02Icon} />
            </GlassButtonGroupItem>
            <GlassButtonGroupSeparator />
            <GlassDropdownMenuTrigger asChild>
              <GlassButtonGroupItem aria-label="更多操作">
                <HugeiconsIcon icon={MoreHorizontalIcon} />
              </GlassButtonGroupItem>
            </GlassDropdownMenuTrigger>
          </GlassButtonGroup>
          <GlassDropdownMenuContent align="end" className="min-w-52">
            <GlassDropdownMenuItem onSelect={exportJson}>
              <HugeiconsIcon icon={Download01Icon} />
              导出全部数据
            </GlassDropdownMenuItem>
            <GlassDropdownMenuItem onSelect={exportCsv}>
              <HugeiconsIcon icon={FileExportIcon} />
              导出待办 CSV
            </GlassDropdownMenuItem>
            <GlassDropdownMenuSeparator />
            <GlassDropdownMenuItem onSelect={() => setView('settings')}>
              <HugeiconsIcon icon={Settings02Icon} />
              打开设置
            </GlassDropdownMenuItem>
          </GlassDropdownMenuContent>
        </GlassDropdownMenu>

        <GlassActionButton
          size="lg"
          material="tinted"
          className="topbar-sync bg-[var(--emerald)] text-white"
          pendingLabel="同步中"
          successLabel="已同步"
          resetAfter={3000}
          icon={<HugeiconsIcon icon={RefreshIcon} />}
          onAction={() => runSync()}
        >
          同步数据
        </GlassActionButton>
      </div>

    </header>
  );
}
