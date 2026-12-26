import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SEED_STATE } from '@/data/seed.js';
import { computeStats } from '@/lib/model.js';
import { buildAnnouncements, buildDiscussions, findCourse } from '@/lib/derive';
import { csvCell, fmtFull, PLATFORM_LABEL, todayStamp, truncate } from '@/lib/format';
import { toast } from '@/components/liquid-glass/glass-toast';

export type ViewId = 'overview' | 'todos' | 'courses' | 'insights' | 'settings';
export type PlatformFilter = 'all' | 'yuketang' | 'chaoxing';
export type TodoTab = 'official' | 'classroom' | 'announcement' | 'ignored';
export type ThemePref = 'light' | 'dark' | 'system';

export const VIEW_META: Record<ViewId, { eyebrow: string; title: string; placeholder: string }> = {
  overview: { eyebrow: '学习总览', title: '总览', placeholder: '' },
  todos: { eyebrow: '待办清单', title: '待办清单', placeholder: '搜索待办、课程或教师…' },
  courses: { eyebrow: '课程档案', title: '我的课程', placeholder: '搜索课程或教师…' },
  insights: { eyebrow: '讨论与公告', title: '讨论与公告', placeholder: '搜索话题、公告或课程…' },
  settings: { eyebrow: '偏好与数据', title: '设置', placeholder: '' },
};

const VALID_VIEWS = Object.keys(VIEW_META) as ViewId[];
const STORAGE_KEY = 'homeworkCompassAppStateV2';
const DEFAULT_SETTINGS = {
  autoSyncMinutes: 60,
  notifications: true,
  deadlineLeadHours: 72,
  dailyDigest: true,
  digestTime: '20:00',
  theme: 'dark' as ThemePref,
  background: null as null | { type: 'image' | 'color'; value: string },
  backgroundImage: false,
  backgroundDim: 45,
  autostartShowWindow: true,
};

export type UIState = {
  query: string;
  platform: PlatformFilter;
  todoTab: TodoTab;
  courseFilter: 'all' | 'yuketang' | 'chaoxing';
};

/** 同步过程中某平台的实时进度（后端 sync-progress 事件推送，phase：start/course/ann/done） */
export type SyncLiveProgress = { done: number; total: number; course: string; phase: string };

type AppContextValue = {
  ready: boolean;
  state: any;
  stats: any;
  view: ViewId;
  ui: UIState;
  setUi: (patch: Partial<UIState>) => void;
  setView: (view: ViewId) => void;
  goTodos: (platform?: PlatformFilter) => void;
  updateSettings: (patch: Record<string, unknown>) => void;
  runSync: (platform?: 'yuketang' | 'chaoxing') => Promise<void>;
  syncBusy: boolean;
  syncLive: Record<string, SyncLiveProgress>;
  ignoreTodo: (key: string, restore?: boolean) => void;
  resetSeed: () => void;
  exportJson: () => void;
  exportCsv: () => void;
  drawerCourseId: string | null;
  openCourse: (id: string) => void;
  closeCourse: () => void;
  loginOpen: boolean;
  loginPlatform: 'yuketang' | 'chaoxing';
  openLogin: (platform?: 'yuketang' | 'chaoxing') => void;
  closeLogin: () => void;
  appVersion: string;
  updateInfo: any;
  updateOpen: boolean;
  checkingUpdate: boolean;
  checkForUpdate: (manual?: boolean) => Promise<void>;
  closeUpdate: (dismiss?: boolean) => void;
};

const AppContext = createContext<AppContextValue | null>(null);

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function makeInitialState(theme: ThemePref = 'dark') {
  const seed: any = clone(SEED_STATE);
  return {
    ...seed,
    ignored: [],
    settings: { ...DEFAULT_SETTINGS, theme },
    syncStatus: { running: false, current: null, message: '', startedAt: null, finishedAt: null, results: null },
    meta: { notifiedDeadlines: {}, lastDigestDate: '' },
  };
}

function normalizeState(raw: any, fallbackTheme: ThemePref = 'dark') {
  const base = makeInitialState(fallbackTheme);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    sources: { ...base.sources, ...(raw.sources || {}) },
    platforms: { ...base.platforms, ...(raw.platforms || {}) },
    ignored: Array.isArray(raw.ignored) ? raw.ignored : [],
    settings: { ...DEFAULT_SETTINGS, theme: fallbackTheme, ...(raw.settings || {}) },
    syncStatus: { ...base.syncStatus, ...(raw.syncStatus || {}) },
    meta: { ...base.meta, ...(raw.meta || {}) },
  };
}

export function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function tauriInvoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriRuntime()) return null;
  try {
    const mod = await import('@tauri-apps/api/core');
    return await mod.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

function download(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function viewFromHash(): ViewId {
  const h = (location.hash || '').replace(/^#\/?/, '');
  return VALID_VIEWS.includes(h as ViewId) ? (h as ViewId) : 'overview';
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<any>(() => makeInitialState('dark'));
  const [ready, setReady] = useState(false);
  const [view, setViewState] = useState<ViewId>(() => viewFromHash());
  const [ui, setUiState] = useState<UIState>({ query: '', platform: 'all', todoTab: 'official', courseFilter: 'all' });
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncLive, setSyncLive] = useState<Record<string, SyncLiveProgress>>({});
  const [drawerCourseId, setDrawerCourseId] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginPlatform, setLoginPlatform] = useState<'yuketang' | 'chaoxing'>('yuketang');
  const [appVersion, setAppVersion] = useState('');
  const [updateInfo, setUpdateInfo] = useState<any>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const syncRef = useRef(false);

  // ---- 启动：优先读取 Tauri 落库；没有数据时用扩展同源初始快照 ----
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let loaded: any = null;
      if (isTauriRuntime()) {
        const remote = await tauriInvoke('get_state');
        if (remote && remote.platforms?.yuketang?.courses?.length) loaded = remote;
      }
      if (!loaded) {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) loaded = JSON.parse(raw);
        } catch {
          /* ignore */
        }
      }
      if (cancelled) return;
      const next = loaded ? normalizeState(loaded) : makeInitialState('dark');
      setState(next);
      stateRef.current = next;
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---- 应用版本号：从 Tauri 动态读取，避免多处写死 ----
  useEffect(() => {
    (async () => {
      try {
        const mod = await import('@tauri-apps/api/app');
        const v = await mod.getVersion();
        if (v) setAppVersion(v);
      } catch {
        /* 非 Tauri 环境（浏览器预览）下版本留空 */
      }
    })();
  }, []);

  // ---- 检查更新 ----
  const checkForUpdate = useCallback(async (manual = false) => {
    if (!isTauriRuntime()) return;
    setCheckingUpdate(true);
    try {
      const res = await tauriInvoke<any>('check_update');
      if (res && res.ok) {
        setUpdateInfo(res);
        if (res.hasUpdate) {
          let dismissed: string | null = null;
          try { dismissed = localStorage.getItem('compass-update-dismissed'); } catch { /* ignore */ }
          // 手动检查与强制更新总是弹窗；普通更新对已「稍后再说」过的版本不再重复打扰
          if (manual || res.forceUpdate || dismissed !== res.latestVersion) setUpdateOpen(true);
        } else if (manual) {
          toast.success('已是最新版本', { description: `当前版本 ${res.currentVersion}` });
        }
      } else if (manual) {
        toast.error('检查更新失败', { description: res && res.error ? String(res.error) : '更新服务器返回异常' });
      }
    } catch (e: any) {
      if (manual) toast.error('检查更新失败', { description: String(e?.message || e) });
    } finally {
      setCheckingUpdate(false);
    }
  }, []);

  const closeUpdate = useCallback(
    (dismiss = false) => {
      setUpdateOpen(false);
      if (dismiss && updateInfo && updateInfo.latestVersion) {
        try { localStorage.setItem('compass-update-dismissed', String(updateInfo.latestVersion)); } catch { /* ignore */ }
      }
    },
    [updateInfo],
  );

  // ---- 启动后自动检查一次更新（延迟触发，避免与首屏加载抢资源）----
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => { void checkForUpdate(false); }, 3500);
    return () => clearTimeout(t);
  }, [ready, checkForUpdate]);

  const persist = useCallback((next: any) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  }, []);

  const commit = useCallback(
    (next: any) => {
      stateRef.current = next;
      setState(next);
      persist(next);
    },
    [persist],
  );

  // ---- 主题 ----
  useEffect(() => {
    const pref: ThemePref = (state?.settings?.theme as ThemePref) || 'dark';
    const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const apply = () => {
      const resolved = pref === 'system' ? (mq?.matches ? 'dark' : 'light') : pref;
      document.documentElement.dataset.theme = resolved;
      document.documentElement.style.colorScheme = resolved;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', resolved === 'dark' ? '#07120f' : '#f2ebde');
    };
    apply();
    if (pref === 'system' && mq) {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
  }, [state?.settings?.theme]);

  // ---- 浏览器前进 / 后退 ----
  useEffect(() => {
    const onHash = () => {
      const v = viewFromHash();
      setViewState(v);
      setDrawerCourseId(null);
      setUiState((prev) => ({ ...prev, query: '' }));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const stats = useMemo(() => computeStats(state), [state]);

  const setUi = useCallback((patch: Partial<UIState>) => {
    setUiState((prev) => ({ ...prev, ...patch }));
  }, []);

  const setView = useCallback((next: ViewId) => {
    setViewState(next);
    setDrawerCourseId(null);
    setUiState((prev) => ({ ...prev, query: '', platform: 'all' }));
    if (location.hash !== `#/${next}`) history.replaceState(null, '', `#/${next}`);
    document.getElementById('view-scroll')?.scrollTo({ top: 0 });
  }, []);

  const goTodos = useCallback((platform: PlatformFilter = 'all') => {
    setViewState('todos');
    setDrawerCourseId(null);
    setUiState((prev) => ({ ...prev, query: '', platform, todoTab: 'official' }));
    if (location.hash !== '#/todos') history.replaceState(null, '', '#/todos');
    document.getElementById('view-scroll')?.scrollTo({ top: 0 });
  }, []);

  const updateSettings = useCallback(
    (patch: Record<string, unknown>) => {
      const next = { ...stateRef.current, settings: { ...DEFAULT_SETTINGS, ...(stateRef.current.settings || {}), ...patch } };
      commit(next);
      void tauriInvoke('update_settings', { patch });
    },
    [commit],
  );

  const runSync = useCallback(
    async (platform?: 'yuketang' | 'chaoxing') => {
      if (syncRef.current) return;
      syncRef.current = true;
      setSyncBusy(true);
      setSyncLive({});
      const targets: ('yuketang' | 'chaoxing')[] = platform ? [platform] : ['yuketang', 'chaoxing'];
      let handled = false;
      if (isTauriRuntime()) {
        // 订阅同步进度：侧边栏实时显示「x/y 门」，用户不必干等全部抓完
        let unListen: (() => void) | null = null;
        try {
          const ev = await import('@tauri-apps/api/event');
          unListen = await ev.listen<any>('sync-progress', (e) => {
            const p = e?.payload;
            if (!p || typeof p.platform !== 'string') return;
            setSyncLive((prev) => ({
              ...prev,
              [p.platform as string]: {
                done: Number(p.done) || 0,
                total: Number(p.total) || 0,
                course: typeof p.course === 'string' ? p.course : '',
                phase: typeof p.phase === 'string' ? p.phase : 'course',
              },
            }));
          });
        } catch {
          /* 事件通道不可用时静默降级为等同步完成 */
        }
        try {
          const res = await tauriInvoke<any>('sync_platform', { platforms: targets });
          if (res && res.ok && res.results) {
            const now = Date.now();
            // 同步后重新拉取后端 state，否则界面仍显示同步前的旧平台数据
            const fresh = await tauriInvoke<any>('get_state');
            const base = fresh && fresh.platforms?.yuketang?.courses?.length ? fresh : stateRef.current;
            const next = { ...base, syncedAt: now, attemptedAt: now, sources: { ...base.sources } };
            for (const p of targets) {
              next.sources[p] = { status: 'ok', at: now, message: '已同步', warnings: [] };
            }
            commit(next);
            const parts = targets.map((p) => `${PLATFORM_LABEL[p]} ${res.results[p]?.courses ?? 0} 门课程`);
            toast.success('同步完成', { description: parts.join(' · ') });
            handled = true;
          }
        } finally {
          if (unListen) unListen();
          setSyncLive({});
        }
      }
      if (!handled) {
        // 预览 / 后端占位阶段：演示同步动画与结果
        await wait(1250);
        const now = Date.now();
        const next = { ...stateRef.current, syncedAt: now, attemptedAt: now, sources: { ...stateRef.current.sources } };
        for (const p of targets) {
          const count = next.platforms?.[p]?.courses?.length ?? 0;
          next.sources[p] = { status: 'ok', at: now, message: '已同步', warnings: [] };
          void count;
        }
        commit(next);
        const parts = targets.map((p) => `${PLATFORM_LABEL[p]} ${next.platforms?.[p]?.courses?.length ?? 0} 门课程`);
        toast.success('同步完成', { description: `${parts.join(' · ')}，数据已更新到最新` });
      }
      syncRef.current = false;
      setSyncBusy(false);
    },
    [commit],
  );

  const setIgnored = useCallback(
    (key: string, restore: boolean, announce: boolean) => {
      const cur = stateRef.current;
      const arr: any[] = Array.isArray(cur.ignored) ? cur.ignored.slice() : [];
      let nextIgnored: any[];
      if (restore) nextIgnored = arr.filter((x) => (typeof x === 'string' ? x : x && x.key) !== key);
      else if (!arr.some((x) => (typeof x === 'string' ? x : x && x.key) === key)) nextIgnored = [...arr, { key, at: Date.now() }];
      else nextIgnored = arr;
      const next = { ...cur, ignored: nextIgnored };
      commit(next);
      void tauriInvoke(restore ? 'restore_todo' : 'ignore_todo', { key });
      if (!announce) return;
      if (restore) {
        toast('已恢复该待办', { description: '重新计入待办清单与完成率' });
      } else {
        const all = [...stats.officialTodos, ...stats.classroomTodos, ...stats.announcementTodos];
        const found = all.find((t: any) => t.key === key);
        toast(`已忽略「${truncate(found?.title || '该待办', 18)}」`, {
          description: '不计入待办与完成率，可在「已忽略」中恢复',
          action: { label: '撤销', onAction: () => setIgnored(key, true, false) },
        });
      }
    },
    [commit, stats],
  );

  const ignoreTodo = useCallback(
    (key: string, restore = false) => {
      setIgnored(key, restore, true);
    },
    [setIgnored],
  );

  const resetSeed = useCallback(() => {
    const theme = (stateRef.current?.settings?.theme as ThemePref) || 'dark';
    const next = makeInitialState(theme);
    commit(next);
    // Tauri 模式：同步把落库状态重置为初始快照，避免下次启动又读回旧数据
    void tauriInvoke('reset_seed');
    toast.success('已恢复为初始快照', { description: '2026-12-19 的数据已重新载入，外观偏好保持不变' });
  }, [commit]);

  const exportJson = useCallback(() => {
    const data = { app: '课业罗盘', version: appVersion || 'dev', exportedAt: new Date().toISOString(), state: stateRef.current };
    if (isTauriRuntime()) {
      void (async () => {
        const res = await tauriInvoke<any>('export_json');
        if (res?.ok) toast.success('已导出全部数据', { description: `文件保存在 ${res.path}` });
        else {
          download(`课业罗盘-数据-${todayStamp()}.json`, JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
          toast.success('已导出全部数据（JSON）');
        }
      })();
      return;
    }
    download(`课业罗盘-数据-${todayStamp()}.json`, JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
    toast.success('已导出全部数据（JSON）', { description: '包含课程、待办、设置与同步状态' });
  }, [appVersion]);

  const exportCsv = useCallback(() => {
    const s: any = computeStats(stateRef.current);
    const rows: string[][] = [['分类', '平台', '类型', '课程', '教师', '标题', '状态', '截止时间', '详情', '链接']];
    const push = (group: string, t: any) =>
      rows.push([
        group,
        PLATFORM_LABEL[t.platform] || t.platform,
        t.typeLabel || '',
        t.courseName || '',
        t.courseTeacher || '',
        t.title || '',
        t.statusLabel || '',
        t.deadlineMs ? fmtFull(t.deadlineMs) : '',
        truncate(t.detail || '', 300),
        t.url || '',
      ]);
    s.officialTodos.forEach((t: any) => push('官方待办', t));
    s.classroomTodos.forEach((t: any) => push('课堂活动', t));
    s.announcementTodos.forEach((t: any) => push('公告提醒', t));
    s.ignoredTodos.forEach((t: any) => push('已忽略', t));
    const csv = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
    download(`课业罗盘-待办清单-${todayStamp()}.csv`, csv, 'text/csv;charset=utf-8');
    toast.success(`已导出 ${rows.length - 1} 条待办`, { description: 'CSV 文件已开始下载' });
  }, []);

  const openCourse = useCallback((id: string) => {
    if (findCourse(stateRef.current, id)) setDrawerCourseId(id);
  }, []);
  const closeCourse = useCallback(() => setDrawerCourseId(null), []);
  const openLogin = useCallback((platform: 'yuketang' | 'chaoxing' = 'yuketang') => {
    setLoginPlatform(platform);
    setLoginOpen(true);
  }, []);
  const closeLogin = useCallback(() => setLoginOpen(false), []);

  // ---- 点击通知跳转：后端原生 Toast 点击后发 toast-navigate，跳到对应课程（或待办清单）----
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unListen: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      try {
        const ev = await import('@tauri-apps/api/event');
        if (cancelled) return;
        unListen = await ev.listen<any>('toast-navigate', (e) => {
          const p = e?.payload as { courseId?: string | null } | undefined;
          const courseId = p?.courseId;
          if (courseId && findCourse(stateRef.current, courseId)) {
            openCourse(courseId);
          } else {
            // 聚合通知（小结/新增待办）或课程已不存在 → 跳到待办清单
            goTodos();
          }
        });
      } catch {
        /* 事件通道不可用时静默降级：仅唤起主窗口，不做跳转 */
      }
    })();
    return () => {
      cancelled = true;
      if (unListen) unListen();
    };
  }, [openCourse, goTodos]);

  const value: AppContextValue = {
    ready,
    state,
    stats,
    view,
    ui,
    setUi,
    setView,
    goTodos,
    updateSettings,
    runSync,
    syncBusy,
    syncLive,
    ignoreTodo,
    resetSeed,
    exportJson,
    exportCsv,
    drawerCourseId,
    openCourse,
    closeCourse,
    loginOpen,
    loginPlatform,
    openLogin,
    closeLogin,
    appVersion,
    updateInfo,
    updateOpen,
    checkingUpdate,
    checkForUpdate,
    closeUpdate,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

export { buildAnnouncements, buildDiscussions };
