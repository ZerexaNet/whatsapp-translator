/**
 * AI 模块 v2 - 通过 background service worker 规避 CORS
 *
 * 关键修复：
 *   - 不再直接在 content script 中 fetch AI 接口（会被 CORS 拦截）
 *   - 改为通过 chrome.runtime.sendMessage 把请求转发给 background
 *   - background service worker 不受 CORS 限制，可直连任意 API
 *
 * 在 options 页面用户可配置：
 *   - apiKey:   必填
 *   - baseUrl:  默认 https://api.openai.com/v1
 *   - model:    默认 gpt-4o-mini
 *   - polishStyle: 润色风格（自然 / 正式 / 口语化）
 */
(function (global) {
  'use strict';

  const DEFAULT_SETTINGS = {
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    polishStyle: 'natural'
  };

  const STYLE_PROMPTS = {
    natural: '请把下面的文字润色得更自然、流畅、地道，保持原意和原语言不变。请注意！原语言不变！原语言不变！原语言不变！',
    formal: '请把下面的文字润色为正式、专业的商务/书面风格，保持原意和原语言不变。请注意！原语言不变！原语言不变！原语言不变！',
    casual: '请把下面的文字润色为更口语化、亲切随意的对话风格，保持原意和原语言不变。请注意！原语言不变！原语言不变！原语言不变！'
  };

  const AI = {
    getSettings() {
      return new Promise((resolve) => {
        chrome.storage.sync.get('aiSettings', (result) => {
          resolve({ ...DEFAULT_SETTINGS, ...(result.aiSettings || {}) });
        });
      });
    },

    saveSettings(settings) {
      return new Promise((resolve) => {
        chrome.storage.sync.set({ aiSettings: { ...DEFAULT_SETTINGS, ...settings } }, resolve);
      });
    },

    /**
     * 润色文本 - 通过 background service worker 发起请求
     * background 不受 CORS 限制
     */
    async polish(text, overrideSettings) {
      const settings = { ...(await this.getSettings()), ...(overrideSettings || {}) };
      if (!settings.apiKey) {
        throw new Error('尚未配置 AI API Key，请点击插件图标 → 设置 进行配置。');
      }

      const systemPrompt =
        '你是一位专业的文字润色助手。' +
        (STYLE_PROMPTS[settings.polishStyle] || STYLE_PROMPTS.natural) +
        '只返回润色后的正文，不要加引号、不要解释、不要添加任何额外说明。';

      const body = {
        model: settings.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: text }
        ],
        temperature: 0.7,
        stream: false
      };

      const baseUrl = (settings.baseUrl || '').replace(/\/+$/, '');
      const url = `${baseUrl}/chat/completions`;

      // 通过 background service worker 发起请求（规避 CORS）
      const response = await new Promise((resolve, reject) => {
        try {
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
                body: JSON.stringify(body)
              }
            },
            (resp) => {
              if (chrome.runtime.lastError) {
                reject(new Error(`扩展通信失败: ${chrome.runtime.lastError.message}（请尝试重启浏览器或重新加载扩展）`));
                return;
              }
              if (!resp) {
                reject(new Error('background 未响应（service worker 可能已休眠，请重试）'));
                return;
              }
              resolve(resp);
            }
          );
        } catch (e) {
          reject(new Error(`调用 background 失败: ${e.message}`));
        }
      });

      if (!response.ok) {
        let errMsg = `AI 接口返回 ${response.status}`;
        if (response.errorBody && response.errorBody.error && response.errorBody.error.message) {
          errMsg = `AI 接口报错: ${response.errorBody.error.message}`;
        } else if (response.statusText) {
          errMsg = `AI 接口返回 ${response.status}: ${response.statusText}`;
        }
        // 如果是 Failed to fetch（status=0），给出更明确的提示
        if (response.status === 0 || response.isCors) {
          errMsg = `网络/CORS 错误: ${response.statusText || 'Failed to fetch'}。
可能原因：
1. 网络/DNS 问题，无法访问 ${baseUrl}
2. AI 服务端拒绝了请求
3. 扩展的 declarativeNetRequest 规则未生效（请重新加载扩展）

建议：
- 检查 baseUrl 是否正确
- 在浏览器新标签页直接打开 ${baseUrl}/models 看是否能访问
- 在 chrome://extensions 中点扩展旁的"重新加载"按钮，并刷新 WhatsApp Web`;
        }
        throw new Error(errMsg);
      }

      const content = response.data?.choices?.[0]?.message?.content;
      if (!content) throw new Error('AI 接口返回内容为空');
      return content.trim().replace(/^["“”'']|["“”'']$/g, '').trim();
    },

    async testConnection(settings) {
      const merged = { ...DEFAULT_SETTINGS, ...settings };
      if (!merged.apiKey) return { ok: false, message: 'API Key 为空' };
      try {
        const result = await this.polish('Hello, how are you?', merged);
        return { ok: true, message: '连通正常', sample: result };
      } catch (err) {
        return { ok: false, message: err.message };
      }
    }
  };

  global.AI = AI;
})(window);
