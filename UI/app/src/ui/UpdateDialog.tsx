import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog';
import { useApp } from '@/lib/app-context';

function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// 更新流程专用 invoke：错误需要抛给界面展示，不能像普通调用那样吞掉
async function invokeUpdate<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import('@tauri-apps/api/core');
  return await mod.invoke<T>(cmd, args);
}

// 与 glass-dialog.tsx 里 GlassDialogClose 的 solid 变体逐字一致（ACTION + LOOK.solid），
// 保证「稍后再说」与「立即更新」同高同形同材质；主色跟随主题 --emerald。
// 用普通 button 承载而不是 GlassDialogClose：主按钮点击后弹窗必须保持打开（下载/安装中），
// 而 DialogClose 自带关闭行为，会跟更新流程打架。
const DIALOG_ACTION =
  'inline-flex h-12 cursor-pointer items-center justify-center gap-2 rounded-full px-5 text-[15px] font-semibold whitespace-nowrap outline-none transition-[background-color,scale] duration-150 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3291FF] active:scale-[0.97] motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-40 data-[pending]:opacity-60 [&_svg]:size-4 [&_svg]:shrink-0';
const DIALOG_SOLID =
  'bg-[#0088ff] text-white hover:brightness-95 group-data-[glass-tone=dark]/glass:bg-[#0091ff] group-data-[glass-tone=dark]/glass:hover:brightness-110';

type Phase = 'idle' | 'downloading' | 'installing' | 'restarting' | 'error';

const mb = (n: number) => (n / 1024 / 1024).toFixed(1);

/** 发现新版本时弹出的更新提示：应用内下载安装包（带进度），下载完成后自动覆盖并重启。 */
export function UpdateDialog() {
  const { updateOpen, updateInfo, closeUpdate } = useApp();
  const [phase, setPhase] = useState<Phase>('idle');
  const [percent, setPercent] = useState(-1);
  const [received, setReceived] = useState(0);
  const [total, setTotal] = useState(0);
  const [errMsg, setErrMsg] = useState('');
  const busyRef = useRef(false);

  // 弹窗关闭后重置流程状态（延迟一点，避开关闭动画）
  useEffect(() => {
    if (updateOpen) return;
    const t = setTimeout(() => {
      setPhase('idle');
      setPercent(-1);
      setReceived(0);
      setTotal(0);
      setErrMsg('');
    }, 250);
    return () => clearTimeout(t);
  }, [updateOpen]);

  // 监听后端下载进度事件
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    (async () => {
      try {
        const m = await import('@tauri-apps/api/event');
        const u = await m.listen<any>('update-progress', (e) => {
          const p = (e && e.payload) || {};
          if (p.phase !== 'download') return;
          setPercent(typeof p.percent === 'number' ? p.percent : -1);
          if (p.total) setTotal(p.total);
          if (typeof p.received === 'number') setReceived(p.received);
        });
        if (cancelled) u();
        else unlisten = u;
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  const startUpdate = useCallback(async () => {
    if (!updateInfo) return;
    if (busyRef.current) return;
    if (!updateInfo.downloadUrl) {
      setPhase('error');
      setErrMsg('更新包下载地址缺失，请稍后重试');
      return;
    }
    busyRef.current = true;
    setErrMsg('');
    setPercent(0);
    setReceived(0);
    setTotal(0);
    setPhase('downloading');
    try {
      const dl = await invokeUpdate<any>('download_update', {
        url: updateInfo.downloadUrl,
        sha256: updateInfo.sha256 || undefined,
      });
      if (!dl || !dl.ok || !dl.path) throw new Error('下载失败，请重试');
      setPhase('installing');
      const res = await invokeUpdate<any>('apply_update', { path: dl.path });
      if (res && res.ok) setPhase('restarting');
      else throw new Error('启动安装失败，请重试');
    } catch (e: any) {
      setPhase('error');
      setErrMsg(String(e?.message || e || '更新失败'));
    } finally {
      busyRef.current = false;
    }
  }, [updateInfo]);

  if (!updateInfo || !updateInfo.hasUpdate) return null;
  const { currentVersion, latestVersion, changelog, forceUpdate } = updateInfo;
  const isForce = Boolean(forceUpdate);
  const busy = phase === 'downloading' || phase === 'installing' || phase === 'restarting';

  const title =
    phase === 'restarting' ? '正在重启…'
    : phase === 'installing' ? '正在安装…'
    : isForce ? `必须更新到 v${latestVersion}`
    : `发现新版本 v${latestVersion}`;

  let desc: ReactNode = null;
  if (phase === 'idle') {
    desc = (
      <>
        当前 v{currentVersion}。
        {isForce
          ? `此版本为强制更新：必须升级到 v${latestVersion} 后才能继续使用。`
          : '检测到更新的版本。'}
        点击「立即更新」将在应用内下载新版本，完成后自动安装并重启，无需打开浏览器。
        {changelog ? (
          <span style={{ display: 'block', marginTop: 8, whiteSpace: 'pre-line', opacity: 0.85 }}>{changelog}</span>
        ) : null}
      </>
    );
  } else if (phase === 'downloading') {
    desc = <>正在下载安装包{total > 0 ? `（共 ${mb(total)} MB）` : ''}，请勿关闭应用…</>;
  } else if (phase === 'installing') {
    desc = <>下载完成，正在覆盖安装新版本，应用稍后自动重启…</>;
  } else if (phase === 'restarting') {
    desc = <>安装完成，正在重启课业罗盘，启动后即为最新版本 v{latestVersion}。</>;
  } else {
    desc = (
      <>
        更新失败：{errMsg || '未知错误'}。
        {isForce ? '强制更新无法跳过，请重试。' : '可以重试，或稍后再说。'}
      </>
    );
  }

  return (
    // 强制更新时弹窗不可关闭（ESC / 点遮罩均无效），也没有「稍后再说」
    <GlassDialog open={updateOpen} onOpenChange={(next: boolean) => { if (!next && !busy && !isForce) closeUpdate(true); }}>
      <GlassDialogContent className="!w-[min(26rem,calc(100vw-2rem))]">
        <GlassDialogTitle>{title}</GlassDialogTitle>
        <GlassDialogDescription>{desc}</GlassDialogDescription>

        {phase === 'downloading' && (
          <div style={{ margin: '12px 0 4px' }}>
            <div style={{ height: 8, borderRadius: 999, background: 'rgba(127,127,127,0.22)', overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  width: percent >= 0 ? `${Math.max(2, percent)}%` : '12%',
                  borderRadius: 999,
                  background: 'var(--emerald)',
                  transition: 'width .2s ease',
                }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, opacity: 0.7, marginTop: 6 }}>
              <span>{percent >= 0 ? `${percent}%` : '下载中…'}</span>
              <span>{total > 0 ? `${mb(received)} / ${mb(total)} MB` : received > 0 ? `已下载 ${mb(received)} MB` : ''}</span>
            </div>
          </div>
        )}

        <GlassDialogFooter>
          {busy ? null : (
            <>
              {!isForce && (
                <GlassDialogClose onClick={() => closeUpdate(true)}>稍后再说</GlassDialogClose>
              )}
              <button
                type="button"
                onClick={() => void startUpdate()}
                className={`${DIALOG_ACTION} ${DIALOG_SOLID} !bg-[var(--emerald)] hover:!brightness-105`}
              >
                {phase === 'error' ? '重试' : '立即更新'}
              </button>
            </>
          )}
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}