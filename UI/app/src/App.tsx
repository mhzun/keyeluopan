import { useEffect, useState } from 'react';
import { AppProvider, useApp } from '@/lib/app-context';
import { GlassToaster } from '@/components/liquid-glass/glass-toast';
import { Sidebar } from '@/ui/Sidebar';
import { Topbar } from '@/ui/Topbar';
import { CourseDrawer } from '@/ui/CourseDrawer';
import { LoginDialog } from '@/ui/LoginDialog';
import { UpdateDialog } from '@/ui/UpdateDialog';
import { Backdrop } from '@/ui/Backdrop';
import { OverviewView } from '@/views/OverviewView';
import { TodosView } from '@/views/TodosView';
import { CoursesView } from '@/views/CoursesView';
import { InsightsView } from '@/views/InsightsView';
import { SettingsView } from '@/views/SettingsView';
import { sourceShort } from '@/lib/format';

function PageFoot() {
  const { state, appVersion } = useApp();
  const yt = sourceShort(state.sources?.yuketang);
  const cx = sourceShort(state.sources?.chaoxing);
  return (
    <footer className="page-foot">
      <span>
        数据来源：雨课堂（{yt}） · 学习通（{cx}）
      </span>
      <span>课业罗盘 App{appVersion ? ` v${appVersion}` : ''} · 数据仅保存在本机，只读取你自己的账号</span>
    </footer>
  );
}

function Shell() {
  const { ready, view } = useApp();
  const [splashGone, setSplashGone] = useState(false);

  useEffect(() => {
    const el = document.getElementById('view-scroll');
    if (el) el.scrollTop = 0;
  }, [view]);

  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => setSplashGone(true), 520);
    return () => clearTimeout(t);
  }, [ready]);

  if (!ready || !splashGone) {
    return (
      <div className={`splash ${ready ? 'is-leaving' : ''}`} aria-hidden={ready}>
        <span className="splash-mark">
          <svg viewBox="0 0 64 64" width={56} height={56} className="splash-compass" aria-hidden="true">
            <circle cx="32" cy="32" r="26" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
            <circle cx="32" cy="6" r="2" fill="currentColor" opacity="0.5" />
            <circle cx="58" cy="32" r="2" fill="currentColor" opacity="0.5" />
            <circle cx="32" cy="58" r="2" fill="currentColor" opacity="0.5" />
            <circle cx="6" cy="32" r="2" fill="currentColor" opacity="0.5" />
            <g className="splash-needle">
              <path d="M32 12 L37 32 L32 52 L27 32 Z" fill="currentColor" opacity="0.9" />
            </g>
            <circle cx="32" cy="32" r="3.2" fill="currentColor" />
          </svg>
        </span>
        <strong>课业罗盘</strong>
        <span>{ready ? '正在进入看板…' : '正在校准罗盘…'}</span>
      </div>
    );
  }

  return (
    <>
      <Backdrop />
      <div className="ambient" aria-hidden="true">
        <span className="orb orb-a" />
        <span className="orb orb-b" />
        <span className="orb orb-c" />
        <span className="orb orb-d" />
        <span className="ambient-grain" />
      </div>

      <div className="app-shell">
        <Sidebar />
        <main className="main-panel">
          <Topbar />
          <div className="view-scroll" id="view-scroll">
            <div className="view-container" key={view}>
              {view === 'overview' ? <OverviewView /> : null}
              {view === 'todos' ? <TodosView /> : null}
              {view === 'courses' ? <CoursesView /> : null}
              {view === 'insights' ? <InsightsView /> : null}
              {view === 'settings' ? <SettingsView /> : null}
            </div>
            <PageFoot />
          </div>
        </main>
      </div>

      <CourseDrawer />
      <LoginDialog />
      <UpdateDialog />
      <GlassToaster title="通知" labels={{ less: '收起', clear: '全部清除' }} side="bottom" align="end" offset={20} maxVisible={3} />
    </>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
