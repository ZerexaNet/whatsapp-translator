/**
 * 语言检测模块 v4 - 极简版
 *
 * 核心思路：让 Google 翻译自己检测源语言（sl=auto），它的准确率 99%+，
 * 比任何本地启发式或第三方检测 API 都可靠。
 *
 * 本模块只做两件事：
 *   1. isChinese(text) - 判断是否含汉字（用于跳过中文消息的翻译）
 *   2. detect(text) - 仅判断非拉丁字符集（中/日/韩/俄/阿/希/印/泰/希腊）
 *      这些字符集本地 100% 准确，无需 API
 *   3. 其他拉丁语系的语言检测完全交给 Google（见 translator.js 的 translateAndGetLang）
 */
(function (global) {
  'use strict';

  const LanguageDetector = {
    /**
     * 是否包含汉字（简体或繁体）
     */
    isChinese(text) {
      if (!text) return false;
      // CJK 统一表意文字 + 扩展A
      return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(text);
    },

    /**
     * 本地同步检测（仅用于非拉丁字符集，拉丁语系一律返回 'latin'）
     * 拉丁语系的具体语言由 Google 翻译 API 在翻译时返回
     */
    detect(text) {
      if (!text || typeof text !== 'string') return 'en';
      const stripped = text.replace(/\s+/g, '');
      if (stripped.length === 0) return 'en';

      let hasHiragana = false, hasKatakana = false, hasHangul = false;
      let hasCJK = false, hasCyrillic = false, hasArabic = false;
      let hasHebrew = false, hasDevanagari = false, hasThai = false;
      let hasGreek = false, hasLatin = false;

      for (const ch of stripped) {
        const code = ch.codePointAt(0);
        if (code >= 0x3040 && code <= 0x309f) hasHiragana = true;
        else if (code >= 0x30a0 && code <= 0x30ff) hasKatakana = true;
        else if (code >= 0xac00 && code <= 0xd7af) hasHangul = true;
        else if (code >= 0x4e00 && code <= 0x9fff) hasCJK = true;
        else if (code >= 0x0400 && code <= 0x04ff) hasCyrillic = true;
        else if (code >= 0x0600 && code <= 0x06ff) hasArabic = true;
        else if (code >= 0x0590 && code <= 0x05ff) hasHebrew = true;
        else if (code >= 0x0900 && code <= 0x097f) hasDevanagari = true;
        else if (code >= 0x0e00 && code <= 0x0e7f) hasThai = true;
        else if (code >= 0x0370 && code <= 0x03ff) hasGreek = true;
        else if (code >= 0x0041 && code <= 0x024f) hasLatin = true;
      }

      // 非拉丁字符集：本地 100% 准确
      if (hasHiragana || hasKatakana) return 'ja';
      if (hasHangul) return 'ko';
      if (hasCJK) return 'zh-CN';
      if (hasCyrillic) return 'ru';
      if (hasArabic) return 'ar';
      if (hasHebrew) return 'he';
      if (hasDevanagari) return 'hi';
      if (hasThai) return 'th';
      if (hasGreek) return 'el';

      // 拉丁字母：返回 'latin'，具体语种交给 Google 检测
      if (hasLatin) return 'latin';

      return 'en';
    },

    /**
     * 是否为拉丁字母文本（需要 Google 帮忙精确判断语种）
     */
    isLatin(text) {
      return this.detect(text) === 'latin';
    },

    toGoogleTarget(code) {
      const map = {
        'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW', 'zh': 'zh-CN',
        'ja': 'ja', 'ko': 'ko', 'en': 'en',
        'ru': 'ru', 'ar': 'ar', 'he': 'he',
        'hi': 'hi', 'th': 'th', 'el': 'el',
        'fr': 'fr', 'de': 'de', 'es': 'es',
        'pt': 'pt', 'it': 'it', 'vi': 'vi',
        'id': 'id', 'tr': 'tr', 'pl': 'pl',
        'nl': 'nl', 'sv': 'sv', 'uk': 'uk', 'ms': 'ms'
      };
      return map[code] || 'en';
    },

    toChineseName(code) {
      const names = {
        'zh-CN': '简体中文', 'zh-TW': '繁体中文',
        'ja': '日语', 'ko': '韩语', 'en': '英语',
        'ru': '俄语', 'ar': '阿拉伯语', 'he': '希伯来语',
        'hi': '印地语', 'th': '泰语', 'el': '希腊语',
        'fr': '法语', 'de': '德语', 'es': '西班牙语',
        'pt': '葡萄牙语', 'it': '意大利语', 'vi': '越南语',
        'id': '印尼语', 'tr': '土耳其语', 'pl': '波兰语',
        'nl': '荷兰语', 'sv': '瑞典语', 'uk': '乌克兰语',
        'ms': '马来语', 'latin': '拉丁字母'
      };
      return names[code] || code;
    },

    /**
     * 标准化语言代码（Google 返回的可能是 'fr' / 'fra' / 'fr-FR' 等）
     */
    normalizeCode(code) {
      if (!code) return 'en';
      const lower = String(code).toLowerCase();
      if (lower.startsWith('zh')) return 'zh-CN';
      const map = {
        'ja': 'ja', 'jpn': 'ja',
        'ko': 'ko', 'kor': 'ko',
        'ru': 'ru', 'rus': 'ru',
        'ar': 'ar', 'ara': 'ar',
        'he': 'he', 'iw': 'he', 'heb': 'he',
        'hi': 'hi', 'hin': 'hi',
        'th': 'th', 'tha': 'th',
        'el': 'el', 'gre': 'el',
        'vi': 'vi', 'vie': 'vi',
        'id': 'id', 'ind': 'id',
        'fr': 'fr', 'fra': 'fr', 'fre': 'fr',
        'de': 'de', 'deu': 'de', 'ger': 'de',
        'es': 'es', 'spa': 'es',
        'pt': 'pt', 'por': 'pt',
        'it': 'it', 'ita': 'it',
        'tr': 'tr', 'tur': 'tr',
        'pl': 'pl', 'pol': 'pl',
        'nl': 'nl', 'nld': 'nl', 'dut': 'nl',
        'sv': 'sv', 'swe': 'sv',
        'uk': 'uk', 'ukr': 'uk',
        'ms': 'ms', 'msa': 'ms', 'may': 'ms'
      };
      return map[lower] || lower.slice(0, 2);
    }
  };

  global.LanguageDetector = LanguageDetector;
})(window);
