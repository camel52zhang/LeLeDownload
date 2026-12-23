// 网络中转设置（Dropbox / Hightail）—— popup.html 与 options.html 共用。
// 读写 chrome.storage.local.relay_base（兼容旧键 dropbox_relay），background.js 解析时读取。
(function () {
  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (_) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(obj, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(keys, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  function isValidRelayUrl(raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:') return true;
      // 与 background.js normalizeRelayBase 一致：本机调试允许 http://localhost / 127.0.0.1
      return u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/i.test(u.hostname);
    } catch (_) {
      return false;
    }
  }

  function initRelaySettings() {
    const input = document.getElementById('relayInput');
    const status = document.getElementById('relayStatus');
    const saveBtn = document.getElementById('relaySave');
    const clearBtn = document.getElementById('relayClear');
    if (!input || !saveBtn) return;

    async function refresh() {
      const got = await storageGet(['relay_base', 'dropbox_relay']);
      const value = String(got.relay_base || got.dropbox_relay || '');
      input.value = value;
      if (status) {
        status.textContent = value
          ? '已启用中转：Dropbox / Hightail 请求将走该地址'
          : '未配置中转：Dropbox / Hightail 直连（国内被阻断时需配置）';
      }
    }

    saveBtn.addEventListener('click', async () => {
      const raw = input.value.trim();
      if (!raw) {
        alert('请输入中转地址，例如 https://relay.你的域名.com/?token=xxx');
        return;
      }
      if (!isValidRelayUrl(raw)) {
        alert('中转地址格式不正确：需要以 https:// 开头（本机调试可用 http://127.0.0.1）');
        return;
      }
      await storageSet({ relay_base: raw });
      await storageRemove(['dropbox_relay']);
      await refresh();
      if (status) status.textContent = '已保存：中转已启用（如仍不生效，请在扩展管理页重新加载扩展）';
    });

    if (clearBtn) {
      clearBtn.addEventListener('click', async () => {
        await storageRemove(['relay_base', 'dropbox_relay']);
        await refresh();
        if (status) status.textContent = '已清除：恢复直连';
      });
    }

    input.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') saveBtn.click();
    });

    refresh();
  }

  window.LeleRelaySettings = { initRelaySettings };
})();
