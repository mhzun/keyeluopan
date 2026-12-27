import { useEffect, useState, type CSSProperties } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  CheckmarkCircle02Icon,
  ComputerIcon,
  Download01Icon,
  FileExportIcon,
  Moon02Icon,
  RotateClockwiseIcon,
  Shield01Icon,
  Sun03Icon,
} from '@hugeicons/core-free-icons';
import { GlassButton } from '@/components/liquid-glass';
import { GlassSelect } from '@/components/liquid-glass/glass-select';
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider';
import { Switch } from '@/components/liquid-glass/controls/Switch';
import { createConfirm, GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogIcon, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog';
import { GlassAccordion, GlassAccordionContent, GlassAccordionItem, GlassAccordionTrigger } from '@/components/liquid-glass/glass-accordion';
import { toast } from '@/components/liquid-glass/glass-toast';
import { PlatformMark } from '@/ui/Brand';
import { useApp, isTauriRuntime, type ThemePref } from '@/lib/app-context';
import { compressImage, putBackground, clearBackground } from '@/lib/background';
import { fmtFull, fmtShort, sourceShort } from '@/lib/format';

const AUTO_OPTIONS = [
  { value: '0', label: '仅手动同步' },
  { value: '30', label: '每 30 分钟' },
  { value: '60', label: '每 1 小时' },
  { value: '120', label: '每 2 小时' },
  { value: '240', label: '每 4 小时' },
];

const THEMES: { id: ThemePref; label: string; icon: any }[] = [
  { id: 'light', label: '浅色', icon: Sun03Icon },
  { id: 'dark', label: '深色', icon: Moon02Icon },
  { id: 'system', label: '跟随系统', icon: ComputerIcon },
];

const RULES = [
  {
    value: 'scope',
    q: '哪些任务计入官方完成率？',
    a: '雨课堂作业 / 考核、雨课堂讨论、学习通作业、学习通教师话题讨论。课堂活动与公告提醒只做提醒，不计入完成率分母。',
  },
  {
    value: 'judge',
    q: '完成状态是怎么判定的？',
    a: '雨课堂作业 / 考核按平台完成状态，讨论看我是否评论；学习通作业按列表状态，教师话题看我是否回复；公告按已读用户列表判定，同学话题不计入。',
  },
  {
    value: 'ignore',
    q: '忽略一条待办会发生什么？',
    a: '该待办会从待办清单移入「已忽略」，同时从完成率分母中剔除，适合确实补不回来的任务；随时可以点「恢复」放回。',
  },
  {
    value: 'privacy',
    q: '我的数据存在哪里？',
    a: '课程、待办、设置与登录态只保存在本机，不上传任何第三方服务器；同步只读取你自己的账号，不接触账号密码。',
  },
];

export function SettingsView() {
  const { state, stats, updateSettings, resetSeed, exportJson, exportCsv, openLogin, appVersion, checkForUpdate, checkingUpdate } = useApp();
  const s = { ...state.settings };
  const [ask] = useState(() => createConfirm());
  // 系统开机自启状态（仅 Tauri 运行时可查；浏览器模式保持 null，面板不显示）
  const [autostart, setAutostartState] = useState<boolean | null>(null);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let alive = true;
    (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const v = await invoke<boolean>('get_autostart');
        if (alive) setAutostartState(!!v);
      } catch {
        /* 查询失败时不显示自启面板，不影响其他设置 */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const onAutostart = async (v: boolean) => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('set_autostart', { enabled: v });
      setAutostartState(v);
    } catch {
      /* 注册失败时静默，开关保持原状 */
    }
  };
  const leadDays = Math.max(1, Math.min(7, Math.round((Number(s.deadlineLeadHours) || 72) / 24)));
  const srcYt = state.sources?.yuketang || {};
  const srcCx = state.sources?.chaoxing || {};
  const warnings = [...(srcYt.warnings || []), ...(srcCx.warnings || [])];

  const onReset = async () => {
    if (await ask()) resetSeed();
  };

  const onBgFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const blob = await compressImage(f);
      await putBackground(blob);
      updateSettings({ backgroundImage: true });
      window.dispatchEvent(new CustomEvent('compass:background'));
    } catch {
      toast.error('背景图设置失败', { description: '图片可能已损坏或格式不受支持，请换一张试试' });
    }
  };

  const onBgRemove = async () => {
    await clearBackground();
    updateSettings({ backgroundImage: false });
    window.dispatchEvent(new CustomEvent('compass:background'));
  };

  return (
    <div className="view-enter">
      <div className="settings-grid">
        <div className="settings-col">
          {/* 同步与提醒 */}
          <section className="panel" style={{ '--i': 0 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot" />
                  同步与提醒
                </h3>
                <p className="panel-sub">自动同步会在后台读取两平台最新数据，读完即释放，不打扰你</p>
              </div>
            </div>

            <div className="select-grid">
              <GlassSelect
                label="自动同步间隔"
                className="!w-full"
                value={String(s.autoSyncMinutes ?? 60)}
                onValueChange={(v) => updateSettings({ autoSyncMinutes: Number(v) })}
                options={AUTO_OPTIONS}
              />
            </div>

            <div className="setting-block">
              <RangeSlider
                label="截止提醒 · 提前天数"
                value={leadDays}
                min={1}
                max={7}
                step={1}
                onChange={(v) => updateSettings({ deadlineLeadHours: v * 24 })}
                color="#4fbf98"
                size="sm"
                showValue
              />
              <p className="setting-hint">带明确截止时间的作业 / 考核，进入截止前 {leadDays} 天时提醒一次。</p>
            </div>

            <div className="setting-switch-row">
              <Switch
                label="桌面通知"
                description="发现新增待办、临近截止或每日小结时发送系统通知"
                checked={!!s.notifications}
                onChange={(v) => updateSettings({ notifications: v })}
                color="#4fbf98"
              />
            </div>

            <div className="setting-switch-row">
              <div className="digest-row">
                <Switch
                  label="每日待办小结"
                  description="每天汇总仍未完成的官方待办，仅在有待办时提醒"
                  checked={!!s.dailyDigest}
                  onChange={(v) => updateSettings({ dailyDigest: v })}
                  color="#4fbf98"
                />
                <label className="time-field-wrap">
                  <span>提醒时间</span>
                  <input
                    type="time"
                    className="time-field"
                    value={s.digestTime || '20:00'}
                    disabled={!s.dailyDigest}
                    onChange={(e) => updateSettings({ digestTime: e.target.value || '20:00' })}
                    aria-label="每日小结时间"
                  />
                </label>
              </div>
            </div>

            <div className="source-status">
              <div>
                <span>雨课堂</span>
                <b>{sourceShort(srcYt)}</b>
              </div>
              <div>
                <span>学习通</span>
                <b>{sourceShort(srcCx)}</b>
              </div>
              {state.attemptedAt ? <p>最近一次尝试同步：{fmtFull(state.attemptedAt)}</p> : null}
            </div>
          </section>

          {/* 后台与自启（仅桌面端） */}
          {isTauriRuntime() ? (
            <section className="panel" style={{ '--i': 1 } as CSSProperties}>
              <div className="panel-head">
                <div>
                  <h3 className="panel-title">
                    <span className="title-dot" />
                    后台与自启
                  </h3>
                  <p className="panel-sub">
                    关闭窗口后应用仍在系统托盘运行，截止提醒与自动同步不中断；右键托盘图标可打开或退出
                  </p>
                </div>
              </div>
              <div className="setting-switch-row">
                <Switch
                  label="开机自启"
                  description="登录系统后自动在后台运行课业罗盘"
                  checked={autostart === true}
                  onChange={onAutostart}
                  color="#4fbf98"
                />
              </div>
              {autostart === true ? (
                <div className="setting-switch-row" style={{ paddingLeft: 20 }}>
                  <Switch
                    label="自启时显示主界面"
                    description="关闭后开机只在托盘后台运行，不弹出窗口"
                    checked={s.autostartShowWindow !== false}
                    onChange={(v) => updateSettings({ autostartShowWindow: v })}
                    color="#4fbf98"
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {/* 外观 */}
          <section className="panel" style={{ '--i': 1 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot gold" />
                  外观
                </h3>
                <p className="panel-sub">墨绿极光深色与奶油纸感浅色，可跟随系统自动切换</p>
              </div>
            </div>
            <div className="theme-options" role="radiogroup" aria-label="主题">
              {THEMES.map((t) => {
                const active = s.theme === t.id;
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`theme-card ${active ? 'is-active' : ''}`}
                    onClick={() => updateSettings({ theme: t.id })}
                  >
                    <span className={`theme-preview tp-${t.id}`} aria-hidden="true">
                      <span className="tp-side">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span className="tp-main">
                        <i className="tp-hero" />
                        <i className="tp-row" />
                        <i className="tp-row short" />
                      </span>
                    </span>
                    <span className="theme-card-label">
                      <HugeiconsIcon icon={Icon} />
                      {t.label}
                      {active ? <HugeiconsIcon icon={CheckmarkCircle02Icon} className="theme-check" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="setting-switch-row">
              <div className="digest-row">
                <div>
                  <b>自定义背景</b>
                  <p className="setting-hint">背景图片只保存在这台电脑上，不会上传；界面会以毛玻璃效果呈现它</p>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <label className="row-ghost" style={{ cursor: 'pointer' }}>
                    <input type="file" accept="image/*" style={{ display: 'none' }} onChange={onBgFile} />
                    选择图片
                  </label>
                  {s.backgroundImage ? (
                    <button type="button" className="row-ghost" onClick={onBgRemove}>移除</button>
                  ) : null}
                </div>
              </div>
            </div>
            {s.backgroundImage ? (
              <div className="setting-switch-row">
                <div className="digest-row">
                  <div>
                    <b>背景暗度</b>
                    <p className="setting-hint">压暗背景让文字更易读（0–80%）</p>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="range"
                      min={0}
                      max={80}
                      step={5}
                      value={Number(s.backgroundDim ?? 35)}
                      onChange={(e) => updateSettings({ backgroundDim: Number(e.target.value) })}
                    />
                    <span>{Number(s.backgroundDim ?? 35)}%</span>
                  </div>
                </div>
              </div>
            ) : null}
            <p className="setting-hint">顶栏的太阳 / 月亮按钮也可以快速切换浅色与深色。</p>
          </section>

          {/* 关于 */}
          <section className="panel" style={{ '--i': 2 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot" />
                  关于课业罗盘
                </h3>
                <p className="panel-sub">App{appVersion ? ` v${appVersion}` : ''} · 非官方自用学习工具</p>
              </div>
              <GlassButton size="sm" icon={<HugeiconsIcon icon={RotateClockwiseIcon} />} iconPosition="start" onClick={() => void checkForUpdate(true)}>
                {checkingUpdate ? '检查中…' : '检查更新'}
              </GlassButton>
            </div>
            <ul className="about-list">
              <li>
                <b>作者</b>：Mohuanzun
              </li>
              <li>
                <b>只读采集</b>：复用本机已登录的雨课堂 / 学习通会话，读取作业、讨论、公告与章节进度，不读取其它数据。
              </li>
              <li>
                <b>本机优先</b>：所有数据与登录态都保存在本机，不同步到云端，也不上传任何第三方服务器。
              </li>
              <li>
                <b>使用提醒</b>：本工具仅供个人学习规划参考，请遵守学校与平台的使用规定，不要高频同步。
              </li>
            </ul>
          </section>
        </div>

        <div className="settings-col">
          {/* 账号与平台连接 */}
          <section className="panel" style={{ '--i': 1 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot" />
                  账号与平台连接
                </h3>
                <p className="panel-sub">登录状态由 App 保存在本机，重启电脑后依然在线</p>
              </div>
              <span className="local-badge">
                <HugeiconsIcon icon={Shield01Icon} />
                本机模式
              </span>
            </div>

            <div className="account-list">
              {(['yuketang', 'chaoxing'] as const).map((p) => {
                const src = p === 'yuketang' ? srcYt : srcCx;
                const count = stats.courses[p];
                const label = p === 'yuketang' ? '雨课堂' : '学习通';
                const ok = src.status === 'ok';
                return (
                  <div key={p} className="account-row">
                    <PlatformMark platform={p} size="lg" />
                    <div className="account-info">
                      <strong>
                        {label}
                        <span className={`state-pill ${ok ? 'ok' : 'seed'}`}>
                          <i />
                          {ok ? '已同步' : src.status === 'seed' ? '初始快照' : sourceShort(src)}
                        </span>
                      </strong>
                      <span>
                        {state.user?.name || '同学'} · {state.user?.schoolNumber || '本机账号'} · {count} 门课程
                      </span>
                    </div>
                    <GlassButton size="sm" onClick={() => openLogin(p)}>
                      重新扫码
                    </GlassButton>
                  </div>
                );
              })}
            </div>
            <p className="setting-hint">扫码登录在 App 内完成，二维码有效期约 5 分钟；确认后自动同步对应平台。</p>
          </section>

          {/* 数据管理 */}
          <section className="panel" style={{ '--i': 2 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot gold" />
                  数据管理
                </h3>
                <p className="panel-sub">数据只保存在本机，可随时导出备份或恢复初始快照</p>
              </div>
            </div>

            <div className="data-stats">
              <div>
                <b>{stats.officialTotal}</b>
                <span>官方任务</span>
              </div>
              <div>
                <b>{stats.officialPending}</b>
                <span>官方待处理</span>
              </div>
              <div>
                <b>{stats.courses.yuketang + stats.courses.chaoxing}</b>
                <span>已收录课程</span>
              </div>
              <div>
                <b>{stats.ignoredCount}</b>
                <span>已忽略</span>
              </div>
            </div>

            <div className="data-actions">
              <GlassButton size="md" icon={<HugeiconsIcon icon={Download01Icon} />} iconPosition="start" onClick={exportJson}>
                导出全部数据
              </GlassButton>
              <GlassButton size="md" icon={<HugeiconsIcon icon={FileExportIcon} />} iconPosition="start" onClick={exportCsv}>
                导出待办 CSV
              </GlassButton>
              <GlassButton
                size="md"
                material="tinted"
                className="bg-[#b8523a] text-white dark:bg-[#c96a4f]"
                icon={<HugeiconsIcon icon={RotateClockwiseIcon} />}
                iconPosition="start"
                onClick={() => void onReset()}
              >
                恢复初始快照
              </GlassButton>
            </div>

            <p className="setting-hint">
              当前数据截至 {fmtShort(state.syncedAt)}，恢复初始快照会重新载入 2026-12-19 的采集数据。
            </p>
            {warnings.length ? (
              <div className="warn-box">
                <b>最近一次同步提示（{warnings.length} 项）</b>
                <ul>
                  {warnings.slice(0, 6).map((w: any, i: number) => (
                    <li key={i}>{typeof w === 'string' ? w : `${w.course || ''}${w.course ? '：' : ''}${w.message || ''}`}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>

          {/* 完成判定 */}
          <section className="panel rules-panel" style={{ '--i': 3 } as CSSProperties}>
            <div className="panel-head">
              <div>
                <h3 className="panel-title">
                  <span className="title-dot" />
                  完成判定与数据说明
                </h3>
                <p className="panel-sub">与浏览器扩展保持同一套完成判定规则</p>
              </div>
            </div>
            <div className="rules-stage">
              <span className="rules-glow a" aria-hidden="true" />
              <span className="rules-glow b" aria-hidden="true" />
              <GlassAccordion variant="tiles" defaultValue={['scope']} tempo="quick" className="rules-accordion">
                {RULES.map((r) => (
                  <GlassAccordionItem key={r.value} value={r.value}>
                    <GlassAccordionTrigger>{r.q}</GlassAccordionTrigger>
                    <GlassAccordionContent>{r.a}</GlassAccordionContent>
                  </GlassAccordionItem>
                ))}
              </GlassAccordion>
            </div>
          </section>
        </div>
      </div>

      <GlassDialog alert controller={ask.controller}>
        <GlassDialogContent>
          <GlassDialogIcon>
            <HugeiconsIcon icon={RotateClockwiseIcon} />
          </GlassDialogIcon>
          <GlassDialogTitle>恢复为初始快照？</GlassDialogTitle>
          <GlassDialogDescription>当前同步的数据、忽略记录与待办基线会被 2026-12-19 的初始快照覆盖。外观偏好会保留，此操作无法撤销。</GlassDialogDescription>
          <GlassDialogFooter>
            <GlassDialogClose>取消</GlassDialogClose>
            <GlassDialogClose variant="solid" value="confirm" className="!bg-[#2a7d65] text-white hover:!brightness-105">
              恢复快照
            </GlassDialogClose>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
}
