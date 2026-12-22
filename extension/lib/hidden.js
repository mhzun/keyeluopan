// 课业罗盘 · 隐藏采集窗口工具
// 同步 / 扫码登录需要在平台域名下执行脚本，但又不希望用户看到标签页跳动：
// 统一在「最小化窗口」里打开采集页，用完即关闭整个窗口。

export async function openHiddenWindow(url) {
  const win = await chrome.windows.create({ url, state: 'minimized' });
  const tab = win.tabs && win.tabs[0];
  return { windowId: win.id, tabId: tab ? tab.id : null };
}

export async function closeHiddenWindow(h) {
  if (!h) return;
  if (h.windowId != null) {
    try {
      await chrome.windows.remove(h.windowId);
      return;
    } catch (e) { /* ignore */ }
  }
  if (h.tabId != null) {
    try {
      await chrome.tabs.remove(h.tabId);
    } catch (e) { /* ignore */ }
  }
}

export async function safeGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    return null;
  }
}