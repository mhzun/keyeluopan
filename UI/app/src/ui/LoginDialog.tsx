import { useCallback, useEffect, useRef, useState } from 'react';
import { GlassTabs } from '@/components/liquid-glass';
import { GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog';
import { PlatformMark } from '@/ui/Brand';
import { useApp } from '@/lib/app-context';

// 登录阶段：与后端 login session.state 对齐（starting 映射为 loading）
type Stage = 'loading' | 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error';

const STAGE_TEXT: Record<Stage, string> = {
  loading: '正在获取登录二维码…',
  waiting: '等待扫码…',
  scanned: '已扫码，请在手机上确认',
  confirmed: '登录成功，正在同步数据',
  expired: '二维码已失效，请点击刷新',
  error: '登录失败，请重试',
};

function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function invoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriRuntime()) return null;
  try {
    const mod = await import('@tauri-apps/api/core');
    return await mod.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

function mapStage(state: string | undefined | null): Stage {
  switch (state) {
    case 'starting':
      return 'loading';
    case 'waiting':
      return 'waiting';
    case 'scanned':
      return 'scanned';
    case 'confirmed':
      return 'confirmed';
    case 'expired':
      return 'expired';
    case 'error':
      return 'error';
    default:
      return 'waiting';
  }
}

export function LoginDialog() {
  const { loginOpen, loginPlatform, closeLogin, runSync } = useApp();
  const [platform, setPlatform] = useState<'yuketang' | 'chaoxing'>(loginPlatform);
  const [stage, setStage] = useState<Stage>('loading');
  const [qrImage, setQrImage] = useState('');
  const [message, setMessage] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);

  const pollRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const confirmedHandledRef = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollRef.current != null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const applySession = useCallback((session: any, fallbackState?: string) => {
    if (!session) return;
    const st = mapStage(session.state || fallbackState);
    setStage(st);
    if (typeof session.qrImage === 'string' && session.qrImage) setQrImage(session.qrImage);
    setMessage(session.message || '');
  }, []);

  // 打开弹窗 / 切换平台 / 刷新 → 发起登录
  useEffect(() => {
    if (!loginOpen) return;
    let cancelled = false;
    confirmedHandledRef.current = false;
    setStage('loading');
    setMessage('');
    setQrImage('');

    (async () => {
      if (!isTauriRuntime()) {
        setStage('error');
        setMessage('请在桌面应用内完成扫码登录（浏览器预览无登录能力）');
        return;
      }
      const res = await invoke<any>('login_start', { platform });
      if (cancelled) return;
      if (!res || !res.ok) {
        // 即便失败，也可能带有 session（如已确认/错误）
        if (res && res.session) applySession(res.session);
        setStage(res?.session?.state === 'confirmed' ? 'confirmed' : 'error');
        setMessage(res?.message || res?.session?.message || '发起登录失败');
        return;
      }
      applySession(res.session);
      if (res.session?.state === 'confirmed') setStage('confirmed');
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loginOpen, platform, refreshKey, applySession]);

  // 轮询状态
  useEffect(() => {
    if (!loginOpen) return;
    if (stage !== 'waiting' && stage !== 'scanned') {
      stopPolling();
      return;
    }
    stopPolling();
    pollRef.current = window.setInterval(async () => {
      if (busyRef.current) return;
      busyRef.current = true;
      const res = await invoke<any>('login_status', { platform });
      busyRef.current = false;
      if (res && res.session) applySession(res.session, res.state);
      else if (res && res.state === 'none') {
        setStage('expired');
        setMessage('登录会话已失效，请点击刷新');
      }
    }, 1600);
    return () => stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loginOpen, stage, platform, applySession, stopPolling]);

  // 确认后：关闭弹窗并自动同步（仅一次）
  useEffect(() => {
    if (!loginOpen || stage !== 'confirmed' || confirmedHandledRef.current) return;
    confirmedHandledRef.current = true;
    stopPolling();
    const t = window.setTimeout(() => {
      closeLogin();
      void runSync(platform);
    }, 700);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, loginOpen, platform]);

  // 关闭弹窗 → 结束后台登录会话
  useEffect(() => {
    if (loginOpen) return;
    void invoke('login_stop', { platform });
    stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loginOpen]);

  const refreshQr = useCallback(async () => {
    if (!isTauriRuntime()) {
      setRefreshKey((n) => n + 1);
      return;
    }
    setStage('loading');
    setMessage('');
    const res = await invoke<any>('login_refresh', { platform });
    if (res && res.ok && res.session) applySession(res.session);
    else {
      // 刷新失败则整体重新发起
      setRefreshKey((n) => n + 1);
    }
  }, [platform, applySession]);

  const confirmNow = () => {
    stopPolling();
    closeLogin();
    void runSync(platform);
  };

  const label = platform === 'yuketang' ? '雨课堂' : '学习通';
  const appHint = platform === 'yuketang' ? '微信或雨课堂 App' : '学习通 App';
  const statusText = message || STAGE_TEXT[stage];

  return (
    <GlassDialog open={loginOpen} onOpenChange={(next: boolean) => { if (!next) closeLogin(); }}>
      <GlassDialogContent className="!w-[min(29rem,calc(100vw-2rem))]">
        <GlassDialogTitle>连接学习平台</GlassDialogTitle>
        <GlassDialogDescription>使用{appHint}扫码，登录态只保存在本机，重启电脑后依然有效。</GlassDialogDescription>

        <div className="login-tabs">
          <GlassTabs<'yuketang' | 'chaoxing'>
            aria-label="选择平台"
            size="md"
            value={platform}
            onValueChange={(v) => {
              setPlatform(v);
            }}
            highlightClassName="bg-white dark:bg-[#2f6a58]"
            options={[
              { value: 'yuketang', label: '雨课堂' },
              { value: 'chaoxing', label: '学习通' },
            ]}
          />
        </div>

        <div className="qr-panel">
          <div className={`qr-box stage-${stage}`}>
            {qrImage ? (
              <img
                className="qr-svg"
                src={qrImage}
                alt={`${label}登录二维码`}
                style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
              />
            ) : (
              <div
                className="qr-svg"
                aria-label={`${label}登录二维码加载中`}
                role="img"
                style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <span style={{ fontSize: 12, opacity: 0.6 }}>{stage === 'error' ? '二维码不可用' : '加载中…'}</span>
              </div>
            )}
            <span className="qr-logo">
              <PlatformMark platform={platform} size="sm" />
            </span>
            {stage === 'scanned' || stage === 'confirmed' ? (
              <span className="qr-overlay" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m5 12.5 4.5 4.5L19 7.5" />
                </svg>
              </span>
            ) : null}
          </div>

          <div className="qr-side">
            <span className={`qr-status stage-${stage}`}>
              <i className={`pulse-dot ${stage === 'confirmed' ? 'ok' : stage === 'scanned' ? 'running' : stage === 'error' || stage === 'expired' ? 'danger' : 'seed'}`} />
              {statusText}
            </span>
            <ol className="qr-steps">
              <li className={stage !== 'loading' ? 'is-done' : ''}>
                <i>1</i>打开{appHint}扫一扫
              </li>
              <li className={stage === 'scanned' || stage === 'confirmed' ? 'is-done' : ''}>
                <i>2</i>在手机上确认登录
              </li>
              <li className={stage === 'confirmed' ? 'is-done' : ''}>
                <i>3</i>自动同步{label}最新数据
              </li>
            </ol>
            <button type="button" className="qr-refresh" onClick={() => { void refreshQr(); }}>
              刷新二维码
            </button>
          </div>
        </div>

        <p className="qr-hint">二维码有效期约 5 分钟，失效后会自动刷新；扫码确认后取码窗口会自动关闭。</p>

        <GlassDialogFooter>
          <GlassDialogClose onClick={closeLogin}>取消</GlassDialogClose>
          <GlassDialogClose variant="solid" value="confirm" onClick={confirmNow} className="!bg-[#2a7d65] text-white hover:!brightness-105">
            我已完成扫码
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}
