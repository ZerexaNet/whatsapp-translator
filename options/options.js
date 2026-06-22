/* Options 脚本 - 加载/保存/测试 AI 设置 + 翻译源设置 */

const DEFAULT_AI = {
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  polishStyle: 'natural'
};

const $ = (id) => document.getElementById(id);

function getCurrentSettings() {
  return {
    apiKey: $('apiKey').value.trim(),
    baseUrl: $('baseUrl').value.trim() || DEFAULT_AI.baseUrl,
    model: $('model').value.trim() || DEFAULT_AI.model,
    polishStyle: $('polishStyle').value
  };
}

async function loadSettings() {
  const { aiSettings, translateKeys } = await chrome.storage.sync.get(['aiSettings', 'translateKeys']);
  const s = { ...DEFAULT_AI, ...(aiSettings || {}) };
  $('apiKey').value = s.apiKey || '';
  $('baseUrl').value = s.baseUrl || DEFAULT_AI.baseUrl;
  $('model').value = s.model || DEFAULT_AI.model;
  $('polishStyle').value = s.polishStyle || 'natural';

  const tk = translateKeys || {};
  $('deeplKey').value = tk.deeplKey || '';
}

async function saveSettings() {
  const settings = getCurrentSettings();
  if (!settings.apiKey) {
    showTestResult('error', '保存失败', 'API Key 不能为空');
    return;
  }
  await chrome.storage.sync.set({ aiSettings: settings });
  showTestResult('ok', '已保存', '设置已写入浏览器，所有 WhatsApp Web 标签页将自动生效。');
}

async function saveTranslateKeys() {
  const deeplKey = $('deeplKey').value.trim();
  const { translateKeys } = await chrome.storage.sync.get('translateKeys');
  const tk = { ...(translateKeys || {}), deeplKey };
  await chrome.storage.sync.set({ translateKeys: tk });
  showTranslateResult('ok', '已保存', deeplKey ? 'DeepL Key 已配置，下次翻译时将优先使用 DeepL。' : '已清空 DeepL Key，将使用其他免费翻译源。');
}

function showTranslateResult(type, label, msg) {
  // 复用 testResult 区域显示翻译源保存结果
  const el = $('testResult');
  el.hidden = false;
  el.className = `test-result ${type}`;
  el.innerHTML = `<span class="label">${label}:</span>${msg}`;
}

async function testConnection() {
  const settings = getCurrentSettings();
  if (!settings.apiKey) {
    showTestResult('error', '测试失败', '请先填入 API Key');
    return;
  }
  const btn = $('testBtn');
  btn.disabled = true;
  btn.textContent = '测试中…';
  showTestResult('ok', '请求中', `正在调用 ${settings.model} @ ${settings.baseUrl} ...`);

  try {
    const result = await callPolishViaBg(settings);
    if (result.ok) {
      showTestResult('ok', '连通正常', `示例输出: ${result.sample}`);
    } else {
      showTestResult('error', '连接失败', result.message);
    }
  } catch (err) {
    showTestResult('error', '连接失败', err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg> 测试连通性`;
  }
}

/**
 * 通过 background service worker 调 AI（规避 CORS）
 */
function callPolishViaBg(settings) {
  const baseUrl = (settings.baseUrl || '').replace(/\/+$/, '');
  const url = `${baseUrl}/chat/completions`;
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: 'AI_FETCH',
        payload: {
          url,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${settings.apiKey}`
          },
          body: JSON.stringify({
            model: settings.model,
            messages: [
              { role: 'system', content: '你是一位专业的文字润色助手。把下面的文字润色得更自然流畅，保持原意。只返回润色后的正文。' },
              { role: 'user', content: 'Hello, how are you today?' }
            ],
            temperature: 0.7,
            stream: false
          })
        }
      },
      (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, message: chrome.runtime.lastError.message });
          return;
        }
        if (!resp || !resp.ok) {
          let msg = `HTTP ${resp?.status || 0}`;
          if (resp?.errorBody?.error?.message) msg = resp.errorBody.error.message;
          else if (resp?.statusText) msg = `${resp.status}: ${resp.statusText}`;
          resolve({ ok: false, message: msg });
          return;
        }
        const sample = resp.data?.choices?.[0]?.message?.content?.trim() || '(空)';
        resolve({ ok: true, sample: sample.slice(0, 60) });
      }
    );
  });
}

function showTestResult(type, label, msg) {
  const el = $('testResult');
  el.hidden = false;
  el.className = `test-result ${type}`;
  el.innerHTML = `<span class="label">${label}:</span>${msg}`;
}

function bindEvents() {
  $('saveBtn').addEventListener('click', saveSettings);
  $('testBtn').addEventListener('click', testConnection);
  $('saveTranslateKeysBtn').addEventListener('click', saveTranslateKeys);

  // 预设按钮
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('baseUrl').value = btn.dataset.base;
      $('model').value = btn.dataset.model;
      $('apiKey').focus();
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  loadSettings();
});
