/**
 * 翻译模块 v4 - 多源容错版
 *
 * 翻译源（按优先级）：
 *   1. Google gtx        - 免费，无需 key，最常用
 *   2. 微软 Edge 翻译    - 免费，无需 key（Edge 浏览器内置端点）
 *   3. 有道翻译          - 免费，无需 key（公共端点）
 *   4. DeepL             - 需用户填入 key（可选）
 *   5. MyMemory          - 免费，质量一般，兜底
 *
 * Google 挂了自动切下一家。AI Key 和 DeepL Key 在 options 页配置。
 */
(function (global) {
  'use strict';

  const LOG_PREFIX = '[WA Translator]';
  const log = (...args) => console.log(LOG_PREFIX, ...args);
  const warn = (...args) => console.warn(LOG_PREFIX, ...args);

  const GOOGLE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';

  /**
   * 读取可选的 DeepL/微软 Translator Key 配置
   */
  function getOptionalKeys() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(['translateKeys'], (result) => {
        resolve(result.translateKeys || {});
      });
    });
  }

  /**
   * Google 翻译
   * 返回 { text, sourceLang }
   */
  async function googleTranslate(text, sourceLang, targetLang) {
    const sl = sourceLang || 'auto';
    const tl = LanguageDetector.toGoogleTarget(targetLang);
    const url = `${GOOGLE_ENDPOINT}?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;

    log(`[google] sl=${sl}, tl=${tl}`);
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json, text/plain, */*' }
    });
    if (!resp.ok) throw new Error(`Google HTTP ${resp.status}`);

    const data = await resp.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('Google 响应格式异常');
    }
    const translated = data[0].map((it) => (it && it[0]) ? it[0] : '').join('');

    let detectedSource = null;
    if (data[8] && typeof data[8] === 'string') detectedSource = data[8];
    else if (data[2] && typeof data[2] === 'string') detectedSource = data[2];

    const normalizedSource = detectedSource
      ? LanguageDetector.normalizeCode(detectedSource)
      : (sl !== 'auto' ? sl : 'en');

    log(`[google] ✓ 源语言=${normalizedSource}`);
    return { text: translated, sourceLang: normalizedSource };
  }

  /**
   * 微软 Edge 翻译（免费公共端点，无需 key）
   * 端点：https://edge.microsoft.com/translate_auth 和 https://api.cognitive.microsofttranslator.com
   */
  async function microsoftTranslate(text, sourceLang, targetLang) {
    // 1. 获取临时 token
    const tokenResp = await fetch('https://edge.microsoft.com/translate_auth', {
      method: 'GET'
    });
    if (!tokenResp.ok) throw new Error(`微软 token HTTP ${tokenResp.status}`);
    const tokenData = await tokenResp.json();
    const jwt = tokenData.token || tokenData.access_token || tokenData;
    if (!jwt || typeof jwt !== 'string') throw new Error('微软 token 为空');

    // 2. 调用翻译
    const sl = sourceLang === 'auto' ? '' : sourceLang;
    const tl = targetLang === 'zh-CN' ? 'zh-Hans' : (targetLang === 'zh-TW' ? 'zh-Hant' : targetLang);
    const url = `https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(tl)}${sl ? `&from=${encodeURIComponent(sl)}` : ''}`;

    log(`[microsoft] sl=${sl || 'auto'}, tl=${tl}`);
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${jwt}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify([{ Text: text }])
    });
    if (!resp.ok) throw new Error(`微软 HTTP ${resp.status}`);

    const data = await resp.json();
    if (!Array.isArray(data) || !data[0]) throw new Error('微软响应格式异常');

    const translated = data[0].translations?.[0]?.text || '';
    const detectedSource = data[0].detectedLanguage?.language;

    const normalizedSource = detectedSource
      ? LanguageDetector.normalizeCode(detectedSource)
      : (sl || 'en');

    log(`[microsoft] ✓ 源语言=${normalizedSource}`);
    return { text: translated, sourceLang: normalizedSource };
  }

  /**
   * 有道翻译（公共端点，无需 key）
   * 注意：此端点非官方，可能不稳定，仅作兜底
   */
  async function youdaoTranslate(text, sourceLang, targetLang) {
    const tl = (targetLang === 'zh-CN' || targetLang === 'zh-TW') ? 'zh' : targetLang;
    // 有道公共端点
    const url = `https://fanyi.youdao.com/translate?&doctype=json&type=AUTO&i=${encodeURIComponent(text)}&smartresult=dict`;

    log(`[youdao] tl=${tl}`);
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json, text/plain, */*' }
    });
    if (!resp.ok) throw new Error(`有道 HTTP ${resp.status}`);

    const data = await resp.json();
    if (data.errorCode && data.errorCode !== 0) {
      throw new Error(`有道错误码 ${data.errorCode}`);
    }
    // data.translateResult 是 [[{tgt:"...", src:"..."}], ...]
    if (!data.translateResult || !Array.isArray(data.translateResult)) {
      throw new Error('有道响应格式异常');
    }
    const translated = data.translateResult.map(row =>
      row.map(item => item.tgt || '').join('')
    ).join('');

    // 有道不直接返回源语言，从 type 字段解析
    let detectedSource = 'en';
    if (data.type && data.type.includes('2')) {
      // "ZH_CN2EN" 格式
      const parts = data.type.split('2');
      if (parts.length === 2) {
        const src = parts[0].toLowerCase();
        if (src.includes('zh')) detectedSource = 'zh-CN';
        else if (src.includes('ja')) detectedSource = 'ja';
        else if (src.includes('ko')) detectedSource = 'ko';
        else if (src.includes('fr')) detectedSource = 'fr';
        else if (src.includes('de')) detectedSource = 'de';
        else if (src.includes('es')) detectedSource = 'es';
        else if (src.includes('ru')) detectedSource = 'ru';
        else detectedSource = src.split('_')[0].toLowerCase();
      }
    }

    log(`[youdao] ✓ 源语言=${detectedSource}`);
    return { text: translated, sourceLang: detectedSource };
  }

  /**
   * DeepL 翻译（需要用户填入 Authentication Key）
   * 端点：https://api-free.deepl.com/v2/translate （免费版）
   *       https://api.deepl.com/v2/translate     （Pro 版）
   */
  async function deeplTranslate(text, sourceLang, targetLang, authKey) {
    if (!authKey) throw new Error('DeepL 未配置 key');
    // 根据 key 后缀判断是 Pro 还是 Free
    const endpoint = authKey.endsWith(':fx')
      ? 'https://api-free.deepl.com/v2/translate'
      : 'https://api.deepl.com/v2/translate';

    const sl = sourceLang === 'auto' ? null : sourceLang.toUpperCase().split('-')[0];
    // DeepL 中文目标用 ZH
    const tl = (targetLang === 'zh-CN' || targetLang === 'zh-TW') ? 'ZH' : targetLang.toUpperCase();

    log(`[deepl] sl=${sl || 'auto'}, tl=${tl}`);
    const params = new URLSearchParams();
    params.append('text', text);
    params.append('target_lang', tl);
    if (sl) params.append('source_lang', sl);

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `DeepL-Auth-Key ${authKey}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    if (!resp.ok) throw new Error(`DeepL HTTP ${resp.status}`);

    const data = await resp.json();
    if (!data.translations || !data.translations[0]) {
      throw new Error('DeepL 响应格式异常');
    }
    const translated = data.translations[0].text;
    const detectedSource = data.translations[0].detected_source_language
      ? LanguageDetector.normalizeCode(data.translations[0].detected_source_language.toLowerCase())
      : (sl?.toLowerCase() || 'en');

    log(`[deepl] ✓ 源语言=${detectedSource}`);
    return { text: translated, sourceLang: detectedSource };
  }

  /**
   * MyMemory 翻译（免费兜底，质量一般）
   */
  async function mymemoryTranslate(text, sourceLang, targetLang) {
    const sl = sourceLang === 'auto' ? 'Autodetect' : sourceLang;
    const tl = (targetLang === 'zh-CN' || targetLang === 'zh-TW') ? 'zh-CN' : targetLang;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(sl)}|${encodeURIComponent(tl)}`;

    log(`[mymemory] sl=${sl}, tl=${tl}`);
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json, text/plain, */*' }
    });
    if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);

    const data = await resp.json();
    const translated = data?.responseData?.translatedText;
    if (!translated) throw new Error('MyMemory 响应无 translatedText');

    // 解码 HTML 实体
    const div = document.createElement('div');
    div.innerHTML = translated;
    const text2 = div.textContent || div.innerText || translated;

    const detectedSource = data?.responseData?.detectedSource
      ? LanguageDetector.normalizeCode(data.responseData.detectedSource)
      : (sourceLang === 'auto' ? 'en' : sourceLang);

    log(`[mymemory] ✓ 源语言=${detectedSource}`);
    return { text: text2, sourceLang: detectedSource };
  }

  /**
   * 多源容错翻译
   */
  async function translateWithFallbacks(text, sourceLang, targetLang) {
    const optionalKeys = await getOptionalKeys();
    const errors = [];

    // 源顺序：DeepL(若配 key) → Google → 微软 → 有道 → MyMemory
    const sources = [];
    if (optionalKeys.deeplKey) {
      sources.push({
        name: 'deepl',
        fn: () => deeplTranslate(text, sourceLang, targetLang, optionalKeys.deeplKey)
      });
    }
    sources.push({ name: 'google', fn: () => googleTranslate(text, sourceLang, targetLang) });
    sources.push({ name: 'microsoft', fn: () => microsoftTranslate(text, sourceLang, targetLang) });
    sources.push({ name: 'youdao', fn: () => youdaoTranslate(text, sourceLang, targetLang) });
    sources.push({ name: 'mymemory', fn: () => mymemoryTranslate(text, sourceLang, targetLang) });

    for (const src of sources) {
      try {
        const result = await src.fn();
        if (result.text && result.text.trim()) {
          return result;
        }
        throw new Error('翻译结果为空');
      } catch (e) {
        warn(`✗ [${src.name}] 失败:`, e.message);
        errors.push(`${src.name}: ${e.message}`);
      }
    }
    throw new Error('所有翻译源均失败：' + errors.join(' | '));
  }

  const Translator = {
    async translateToChinese(text) {
      return translateWithFallbacks(text, 'auto', 'zh-CN');
    },

    async translateFromChinese(text, targetLang) {
      let tl = targetLang;
      if (!tl || tl === 'zh-CN' || tl === 'zh-TW' || tl === 'zh') {
        tl = 'en';
      }
      return translateWithFallbacks(text, 'auto', tl);
    },

    /**
     * 诊断翻译源连通性
     */
    async diagnose() {
      const optionalKeys = await getOptionalKeys();
      const sources = [
        { name: 'google', fn: () => googleTranslate('hello', 'auto', 'zh-CN') }
      ];
      if (optionalKeys.deeplKey) {
        sources.push({
          name: 'deepl',
          fn: () => deeplTranslate('hello', 'auto', 'zh-CN', optionalKeys.deeplKey)
        });
      }
      sources.push({ name: 'microsoft', fn: () => microsoftTranslate('hello', 'auto', 'zh-CN') });
      sources.push({ name: 'youdao', fn: () => youdaoTranslate('hello', 'auto', 'zh-CN') });
      sources.push({ name: 'mymemory', fn: () => mymemoryTranslate('hello', 'auto', 'zh-CN') });

      const results = [];
      for (const src of sources) {
        const start = Date.now();
        try {
          const r = await src.fn();
          results.push({
            name: src.name,
            ok: !!r.text,
            latency: Date.now() - start,
            sample: (r.text || '').slice(0, 30),
            detectedSource: r.sourceLang
          });
        } catch (err) {
          results.push({
            name: src.name,
            ok: false,
            latency: Date.now() - start,
            error: err.message
          });
        }
      }
      return results;
    }
  };

  global.Translator = Translator;
})(window);
