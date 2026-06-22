/**
 * Background Service Worker v3
 *
 * 三层保障 AI 调用成功：
 *   1. declarativeNetRequest 解除 AI 域名 CORS（最底层，最稳）
 *   2. AI_FETCH 消息代理（content script/options 通过这里发请求）
 *   3. 详细日志，方便排查
 */

console.log('[BG] Service worker 启动');

// ============ 1. 默认设置初始化 ============
chrome.runtime.onInstalled.addListener(async () => {
  console.log('[BG] onInstalled 触发，初始化默认设置');
  const stored = await chrome.storage.sync.get(['aiSettings', 'extensionSettings', 'translateKeys']);
  if (!stored.aiSettings) {
    await chrome.storage.sync.set({
      aiSettings: {
        apiKey: '',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        polishStyle: 'natural'
      }
    });
  }
  if (!stored.extensionSettings) {
    await chrome.storage.sync.set({
      extensionSettings: {
        autoTranslate: true,
        showSourceLang: true,
        defaultOutgoingLang: 'auto',
        lockedTargetLang: 'auto'
      }
    });
  }
  if (!stored.translateKeys) {
    await chrome.storage.sync.set({ translateKeys: {} });
  }
  // 确保 DNR 规则已注册
  await setupCorsBypassRules();
});

// Service worker 启动时也确保规则就位
setupCorsBypassRules().catch(err => {
  console.error('[BG] DNR 规则注册失败:', err);
});

// ============ 2. declarativeNetRequest 解除所有 AI 域名 CORS ============
// host_permissions 已声明 https://*/* 和 http://*/*，
// 所以这里 DNR 规则只需对扩展发起的请求统一改写 CORS 头
const CORS_BYPASS_RULE_ID = 1001;

async function setupCorsBypassRules() {
  if (!chrome.declarativeNetRequest) {
    console.warn('[BG] declarativeNetRequest API 不可用');
    return;
  }

  // 通用规则：对所有 xmlhttprequest 改写 CORS 响应头
  // 这样无论是 web.whatsapp.com 还是 chrome-extension:// 发起的请求，响应头都会被改写
  const rule = {
    id: CORS_BYPASS_RULE_ID,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [
        { header: 'access-control-allow-origin', operation: 'set', value: '*' },
        { header: 'access-control-allow-methods', operation: 'set', value: 'GET, POST, PUT, DELETE, OPTIONS, HEAD' },
        { header: 'access-control-allow-headers', operation: 'set', value: '*' },
        { header: 'access-control-allow-credentials', operation: 'remove' }
      ]
    },
    condition: {
      resourceTypes: ['xmlhttprequest']
    }
  };

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [CORS_BYPASS_RULE_ID],
      addRules: [rule]
    });
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    console.log('[BG] ✓ CORS 绕过规则已注册，当前规则数:', rules.length);
  } catch (err) {
    console.error('[BG] DNR 规则注册失败:', err);
  }
}

// ============ 3. 设置变更广播 ============
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync') return;
  console.log('[BG] 设置变更:', Object.keys(changes));
  chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }, (tabs) => {
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, {
        type: 'SETTINGS_UPDATED',
        payload: {
          aiSettings: changes.aiSettings?.newValue,
          extensionSettings: changes.extensionSettings?.newValue
        }
      }).catch(() => {});
    }
  });
});

// ============ 4. AI 请求代理 ============
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  console.log('[BG] 收到消息:', msg?.type, '来自:', sender?.url || sender?.tab?.url);

  if (msg?.type === 'AI_FETCH') {
    handleAiFetch(msg.payload, sender)
      .then(result => sendResponse(result))
      .catch(err => {
        console.error('[BG] AI_FETCH 异常:', err);
        sendResponse({
          ok: false,
          status: 0,
          statusText: err.message || '未知错误',
          errorBody: null,
          isCors: isCorsError(err)
        });
      });
    return true; // 异步响应
  }

  if (msg?.type === 'PING_BG') {
    sendResponse({
      ok: true,
      msg: 'background 运行中',
      timestamp: Date.now(),
      url: sender?.url
    });
    return false;
  }

  return false;
});

async function handleAiFetch(payload, sender) {
  const { url, method, headers, body } = payload;
  console.log('[BG] AI 请求开始:', method, url);
  console.log('[BG] 请求 headers:', Object.keys(headers || {}));

  try {
    const fetchOptions = {
      method: method || 'POST',
      headers: headers || { 'Content-Type': 'application/json' }
    };
    if (body && method !== 'GET') {
      fetchOptions.body = body;
    }

    const resp = await fetch(url, fetchOptions);
    console.log('[BG] AI 响应状态:', resp.status, resp.statusText);

    if (!resp.ok) {
      let errorBody = null;
      try { errorBody = await resp.json(); } catch (_) {}
      return {
        ok: false,
        status: resp.status,
        statusText: resp.statusText,
        errorBody
      };
    }

    const data = await resp.json();
    console.log('[BG] ✓ AI 请求成功');
    return { ok: true, data };
  } catch (err) {
    console.error('[BG] AI fetch 异常:', err);
    return {
      ok: false,
      status: 0,
      statusText: err.message || '网络错误',
      errorBody: null,
      isCors: isCorsError(err),
      isNetwork: err.message === 'Failed to fetch'
    };
  }
}

function isCorsError(err) {
  const msg = (err.message || '').toLowerCase();
  // CORS 错误的特征：'failed to fetch' 或 'networkerror' 或包含 'cors'
  // 但 'Failed to fetch' 也可能是网络/DNS 问题，需要进一步判断
  return msg.includes('failed to fetch') ||
         msg.includes('networkerror') ||
         msg.includes('cors') ||
         msg.includes('load failed');
}
