/* Popup 脚本 - 加载/保存设置、显示 AI Key 状态、诊断 */

const DEFAULT_EXT = {
  autoTranslate: true,
  showSourceLang: true,
  defaultOutgoingLang: 'auto',
  lockedTargetLang: 'auto'
};

const DEFAULT_AI = {
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  polishStyle: 'natural'
};

const $ = (id) => document.getElementById(id);

async function loadSettings() {
  const { extensionSettings, aiSettings } = await chrome.storage.sync.get(['extensionSettings', 'aiSettings']);
  const ext = { ...DEFAULT_EXT, ...(extensionSettings || {}) };
  const ai = { ...DEFAULT_AI, ...(aiSettings || {}) };

  $('autoTranslate').checked = ext.autoTranslate;
  $('showSourceLang').checked = ext.showSourceLang;
  $('defaultOutgoingLang').value = ext.defaultOutgoingLang;
  $('lockedTargetLang').value = ext.lockedTargetLang || 'auto';

  updateAiStatus(ai);
}

function updateAiStatus(ai) {
  const card = $('aiStatus');
  const icon = $('aiStatusIcon');
  const title = $('aiStatusTitle');
  const desc = $('aiStatusDesc');

  card.classList.remove('ok', 'error');

  if (!ai.apiKey) {
    card.classList.add('error');
    icon.textContent = '●';
    title.textContent = '未配置 AI Key';
    desc.textContent = '润色功能不可用，点击下方按钮配置';
  } else {
    card.classList.add('ok');
    icon.textContent = '●';
    title.textContent = 'AI Key 已配置';
    desc.textContent = `${ai.model} @ ${ai.baseUrl}`;
  }
}

async function saveExt(key, value) {
  const { extensionSettings } = await chrome.storage.sync.get('extensionSettings');
  const ext = { ...DEFAULT_EXT, ...(extensionSettings || {}) };
  ext[key] = value;
  await chrome.storage.sync.set({ extensionSettings: ext });
}

// ====== 诊断功能 ======
async function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0]));
  });
}

async function runDiagnose() {
  const btn = $('diagnoseBtn');
  const result = $('diagResult');
  btn.disabled = true;
  btn.textContent = '诊断中…';
  result.hidden = false;
  result.innerHTML = '<span class="warn">正在诊断，请稍候…</span>';

  const tab = await getActiveTab();
  if (!tab || !tab.url || !tab.url.includes('web.whatsapp.com')) {
    result.innerHTML = '<span class="fail">✗ 当前标签页不是 WhatsApp Web。</span>\n\n请先打开 https://web.whatsapp.com 并扫码登录，再点诊断。';
    btn.disabled = false;
    btn.textContent = '诊断翻译问题';
    return;
  }

  // 1. Ping content script
  let ping;
  try {
    ping = await chrome.tabs.sendMessage(tab.id, { type: 'PING' });
  } catch (e) {
    result.innerHTML = `<span class="fail">✗ 内容脚本未响应: ${e.message}</span>\n\n可能原因：\n- 扩展刚加载，请刷新 WhatsApp Web 标签页（Ctrl+R / Cmd+R）\n- 扩展被禁用\n- manifest 配置错误`;
    btn.disabled = false;
    btn.textContent = '诊断翻译问题';
    return;
  }

  // 2. 调用诊断
  let diag;
  try {
    diag = await chrome.tabs.sendMessage(tab.id, { type: 'DIAGNOSE_REQUEST' });
  } catch (e) {
    diag = { error: e.message };
  }

  // 3. 渲染结果
  let html = '';
  html += `<span class="section">📋 基本信息</span>\n`;
  html += `URL: ${diag?.url || tab.url}\n`;
  html += `脚本已注入: ${diag?.injected ? '✓' : '✗'}\n`;
  html += `按钮已注入: ${diag?.buttonsInjected ? '✓' : '✗'}\n\n`;

  // Background service worker 健康检查
  html += `<span class="section">🔧 Background 状态</span>\n`;
  try {
    const bgResp = await chrome.runtime.sendMessage({ type: 'PING_BG' });
    if (bgResp?.ok) {
      html += `<span class="ok">✓ 运行中</span> (响应时间: ${new Date(bgResp.timestamp).toLocaleTimeString()})\n`;
      // 检查 DNR 规则
      if (chrome.declarativeNetRequest) {
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        html += `CORS 绕过规则: <span class="ok">✓ 已注册 ${rules.length} 条</span>\n`;
      } else {
        html += `CORS 绕过规则: <span class="fail">✗ declarativeNetRequest API 不可用</span>\n`;
      }
    } else {
      html += `<span class="fail">✗ 未响应</span>\n`;
    }
  } catch (e) {
    html += `<span class="fail">✗ 通信失败: ${e.message}</span>\n`;
  }

  // AI 配置状态
  const { aiSettings } = await chrome.storage.sync.get('aiSettings');
  html += `\n<span class="section">🤖 AI 配置</span>\n`;
  if (aiSettings?.apiKey) {
    html += `API Key: <span class="ok">✓ 已配置</span>\n`;
    html += `Base URL: ${aiSettings.baseUrl || '默认'}\n`;
    html += `Model: ${aiSettings.model || '默认'}\n`;

    // 测试 AI 连通性
    html += `\n<span class="section">🧪 AI 连通性测试</span>\n`;
    try {
      const testResult = await testAiConnection(aiSettings);
      if (testResult.ok) {
        html += `<span class="ok">✓ 连通正常</span>\n示例: ${testResult.sample}\n`;
      } else {
        html += `<span class="fail">✗ ${testResult.message}</span>\n`;
      }
    } catch (e) {
      html += `<span class="fail">✗ 测试异常: ${e.message}</span>\n`;
    }
  } else {
    html += `API Key: <span class="fail">✗ 未配置</span>\n`;
  }
  html += '\n';

  html += `<span class="section">🔍 DOM 检测</span>\n`;
  html += `消息面板: ${diag?.panelFound ? '<span class="ok">✓ 已找到</span>' : '<span class="fail">✗ 未找到</span>'}\n`;
  html += `输入框底部: ${diag?.footerFound ? '<span class="ok">✓ 已找到</span>' : '<span class="fail">✗ 未找到</span>'}\n`;
  html += `输入框: ${diag?.composeBoxFound ? '<span class="ok">✓ 已找到</span>' : '<span class="fail">✗ 未找到</span>'}\n\n`;

  html += `<span class="section">📊 翻译统计</span>\n`;
  html += `已扫描消息: ${diag?.stats?.scanned ?? 0}\n`;
  html += `已翻译消息: ${diag?.stats?.translated ?? 0}\n`;
  html += `翻译失败次数: ${diag?.stats?.failed ?? 0}\n`;
  html += `检测到对方语言: ${diag?.lastIncomingLang || '尚未检测到'}\n`;
  if (diag?.lastError) {
    html += `<span class="fail">最近错误: ${diag.lastError}</span>\n`;
  }
  html += '\n';

  html += `<span class="section">🌐 翻译源连通性测试</span>\n`;
  if (diag?.translateSources?.length) {
    for (const src of diag.translateSources) {
      const status = src.ok
        ? `<span class="ok">✓ ${src.sample} (${src.latency}ms)</span>`
        : `<span class="fail">✗ ${src.error || '失败'}</span>`;
      html += `${src.name}: ${status}\n`;
    }
  } else {
    html += '<span class="warn">无结果</span>\n';
  }

  html += '\n<span class="section">💡 建议</span>\n';
  const suggestions = [];
  if (!diag?.panelFound) suggestions.push('• 当前不在对话页面，请点击某个聊天进入对话');
  if (diag?.translateSources && !diag.translateSources.some(s => s.ok)) {
    suggestions.push('• 所有翻译源都不通，请检查网络代理是否放行 Google 翻译/MyMemory');
  }
  if (aiSettings?.apiKey && (!chrome.declarativeNetRequest)) {
    suggestions.push('• declarativeNetRequest API 不可用，AI 调用可能被 CORS 拦截');
  }
  if (suggestions.length === 0) {
    html += '<span class="ok">• 一切正常，如果仍有问题请尝试刷新页面或打开 F12 控制台查看详细日志</span>\n';
  } else {
    suggestions.forEach(s => html += s + '\n');
  }

  result.innerHTML = html;
  btn.disabled = false;
  btn.textContent = '诊断翻译问题';
}

function bindEvents() {
  $('autoTranslate').addEventListener('change', (e) => saveExt('autoTranslate', e.target.checked));
  $('showSourceLang').addEventListener('change', (e) => saveExt('showSourceLang', e.target.checked));
  $('defaultOutgoingLang').addEventListener('change', (e) => saveExt('defaultOutgoingLang', e.target.value));
  $('lockedTargetLang').addEventListener('change', (e) => saveExt('lockedTargetLang', e.target.value));
  $('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('diagnoseBtn').addEventListener('click', runDiagnose);
}

/**
 * 测试 AI 连通性（走 background 规避 CORS）
 */
function testAiConnection(settings) {
  const baseUrl = (settings.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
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
            model: settings.model || 'gpt-4o-mini',
            messages: [
              { role: 'system', content: '只回复 OK 两个字符' },
              { role: 'user', content: 'test' }
            ],
            temperature: 0,
            stream: false
          })
        }
      },
      (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, message: `通信失败: ${chrome.runtime.lastError.message}` });
          return;
        }
        if (!resp || !resp.ok) {
          let msg = `HTTP ${resp?.status || 0}`;
          if (resp?.errorBody?.error?.message) msg = resp.errorBody.error.message;
          else if (resp?.status === 0 || resp?.isCors) msg = `CORS/网络错误: ${resp?.statusText || 'Failed to fetch'}`;
          else if (resp?.statusText) msg = `${resp.status}: ${resp.statusText}`;
          resolve({ ok: false, message: msg });
          return;
        }
        const sample = resp.data?.choices?.[0]?.message?.content?.trim().slice(0, 40) || '(空)';
        resolve({ ok: true, sample });
      }
    );
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  loadSettings();
});
