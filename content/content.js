/**
 * Content Script - 主入口（增强版 v2）
 *
 * 主要改进：
 *   1. 更稳健的 WhatsApp Web DOM 选择器（多重备选 + 向上向下查找）
 *   2. 全程 console.log 调试日志，可在 F12 控制台查看
 *   3. 暴露诊断接口 window.__WA_TR__，可在控制台手动调用
 *   4. 切换对话时自动重新扫描
 *   5. 按钮注入失败时自动重试
 */
(function () {
  'use strict';

  if (window.__WA_TRANSLATOR_INJECTED__) return;
  window.__WA_TRANSLATOR_INJECTED__ = true;

  const LOG = '[WA Content]';
  const log = (...a) => console.log(LOG, ...a);
  const warn = (...a) => console.warn(LOG, ...a);
  const err = (...a) => console.error(LOG, ...a);

  log('内容脚本开始执行，URL=', location.href);

  // ====== 状态 ======
  const state = {
    autoTranslate: true,
    showSourceLang: true,
    defaultOutgoingLang: 'auto',
    lockedTargetLang: 'auto',      // 手动锁定对方语言（'auto' = 不锁定，使用自动检测）
    lastIncomingLang: null,
    lastTranslation: '',
    buttonsInjected: false,
    processing: false,
    lastError: null,
    stats: { translated: 0, failed: 0, scanned: 0 }
  };

  // ====== DOM 选择器（多重备选）======
  // WhatsApp Web 历史版本的选择器都列在这里，按优先级排序
  const SEL = {
    // 消息面板（整个对话区）
    messagePanel: [
      'div[data-testid="conversation-panel-messages"]',
      '#main div.copyable-area > div[tabindex]',
      '#main div.message-list',
      '#main div[data-testid="msg-page"]'
    ],
    // 每条消息的容器
    messageRow: [
      'div.message-in',
      'div.message-out',
      'div[data-testid="msg-container"]',
      'div[data-testid="conversation-panel-messages"] > div > div'
    ],
    // 单条消息内的文本元素
    messageText: [
      'span.selectable-text.copyable-text',
      'div.selectable-text.copyable-text',
      'span.selectable-text',
      '.copyable-text span[dir="ltr"]',
      '.copyable-text span[dir="auto"]',
      'span[dir="ltr"]',
      'span[dir="auto"]'
    ],
    // 输入框
    composeBox: [
      'div[data-testid="conversation-compose-box-input"]',
      'footer div[contenteditable="true"]',
      'div[contenteditable="true"][data-tab="10"]',
      'div[contenteditable="true"][role="textbox"]'
    ],
    // 底部输入区
    footer: [
      'footer',
      'div[data-testid="conversation-compose-box"]',
      '#main footer'
    ]
  };

  function querySelectorAny(parent, list) {
    for (const sel of list) {
      try {
        const el = parent.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function querySelectorAllAny(parent, list) {
    const seen = new Set();
    const out = [];
    for (const sel of list) {
      try {
        const els = parent.querySelectorAll(sel);
        for (const el of els) {
          if (!seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
        }
      } catch (_) {}
    }
    return out;
  }

  // ====== 提取消息文本（增强版）======
  function extractMessageText(msgEl) {
    // 1) 优先 .copyable-text 容器
    const copyable = msgEl.querySelector('.copyable-text');
    if (copyable) {
      // 在 copyable-text 内找真正的文本 span
      const innerSpan = copyable.querySelector('.selectable-text span, span.selectable-text');
      if (innerSpan && innerSpan.textContent.trim()) {
        return innerSpan.textContent.trim();
      }
      const directSpan = copyable.querySelector('span[dir], span[dir="auto"], span[dir="ltr"]');
      if (directSpan && directSpan.textContent.trim()) {
        return directSpan.textContent.trim();
      }
      // 直接取 copyable-text 全文（排除时间戳元素）
      const clone = copyable.cloneNode(true);
      clone.querySelectorAll('.copyable-text[role="button"], [data-testid="msg-time"], [data-pre-plain-text]').forEach((n) => n.remove());
      const t = clone.textContent.trim();
      if (t) return t;
    }

    // 2) 备选：直接查找 span
    for (const sel of SEL.messageText) {
      const spans = msgEl.querySelectorAll(sel);
      for (const s of spans) {
        const t = (s.textContent || '').trim();
        if (t && t.length > 0) return t;
      }
    }

    // 3) 兜底：取整个消息元素的文本（去掉子节点中的引用/时间戳）
    const clone = msgEl.cloneNode(true);
    clone.querySelectorAll('[data-pre-plain-text], [data-testid="msg-time"], [data-testid="msg-meta"]').forEach((n) => n.remove());
    const txt = (clone.textContent || '').trim();
    return txt;
  }

  // ====== 判断消息方向（in/out）======
  function isOutgoingMessage(el) {
    if (el.classList?.contains('message-out')) return true;
    if (el.classList?.contains('message-in')) return false;
    // 通过父级查找
    const parent = el.closest('.message-in, .message-out, [data-testid="msg-container"]');
    if (parent) {
      if (parent.classList.contains('message-out')) return true;
      if (parent.classList.contains('message-in')) return false;
    }
    // 通过 CSS 浮动方向判断（WhatsApp Web outgoing 在右侧）
    const rect = el.getBoundingClientRect();
    const parentRect = el.parentElement?.getBoundingClientRect();
    if (parentRect && rect.width > 0) {
      const alignRight = (rect.right > parentRect.right - 50) && (rect.left > parentRect.left + 80);
      return alignRight;
    }
    return false;
  }

  function isSystemMessage(el) {
    if (el.classList?.contains('system')) return true;
    if (el.querySelector('[data-testid="msg-system"], .system-message')) return true;
    // 系统消息通常没有 copyable-text
    if (!el.querySelector('.copyable-text')) return true;
    return false;
  }

  function isAlreadyTranslated(el) {
    return !!el.querySelector('.wa-tr-translation');
  }

  // ====== 自动翻译 ======
  // 极简版：让 Google 翻译自己检测源语言（sl=auto），不再做本地预判
  async function translateIncomingMessage(msgEl) {
    if (!state.autoTranslate) return;
    if (isAlreadyTranslated(msgEl)) return;
    if (isSystemMessage(msgEl)) return;

    const text = extractMessageText(msgEl);
    if (!text || text.length < 1) return;
    state.stats.scanned++;

    if (isOutgoingMessage(msgEl)) {
      // 自己发的消息不自动翻译
      return;
    }

    // 含汉字视为中文，不翻译（避免中译中）
    if (LanguageDetector.isChinese(text)) {
      log('对方消息为中文，跳过翻译');
      state.lastIncomingLang = 'zh-CN';
      return;
    }

    // 插入占位
    const placeholder = document.createElement('div');
    placeholder.className = 'wa-tr-translation wa-tr-loading';
    placeholder.textContent = '翻译中…';
    msgEl.appendChild(placeholder);

    try {
      // 一次 API 调用：Google 翻译会自动检测源语言并返回
      const result = await Translator.translateToChinese(text);
      const detected = result.sourceLang;

      // Google 检测为中文，移除占位
      if (detected === 'zh-CN' || detected === 'zh-TW') {
        state.lastIncomingLang = detected;
        placeholder.remove();
        return;
      }

      // 更新最近对方语言
      state.lastIncomingLang = detected;
      log(`对方消息翻译完成，源语言=${detected}，文本="${text.slice(0, 30)}"`);

      placeholder.classList.remove('wa-tr-loading');
      placeholder.innerHTML = '';
      if (state.showSourceLang) {
        const tag = document.createElement('span');
        tag.className = 'wa-tr-lang-tag';
        tag.textContent = `[${LanguageDetector.toChineseName(detected)} → 中文]`;
        placeholder.appendChild(tag);
        placeholder.appendChild(document.createElement('br'));
      }
      const span = document.createElement('span');
      span.className = 'wa-tr-text';
      span.textContent = result.text;
      placeholder.appendChild(span);
      state.stats.translated++;
    } catch (e) {
      placeholder.classList.remove('wa-tr-loading');
      placeholder.classList.add('wa-tr-error');
      placeholder.textContent = `翻译失败：${e.message}`;
      state.stats.failed++;
      state.lastError = e.message;
      err('翻译失败:', e.message);
    }
  }

  // ====== 扫描消息 ======
  function scanMessages() {
    const panel = querySelectorAny(document, SEL.messagePanel);
    if (!panel) {
      warn('未找到消息面板，当前可能不在聊天页');
      return 0;
    }

    const allRows = querySelectorAllAny(panel, SEL.messageRow);
    if (allRows.length === 0) {
      warn('在消息面板中未找到任何消息行');
      return 0;
    }

    log(`扫描到 ${allRows.length} 条消息`);

    // 更新对方最近语言：找最后一条对方消息
    // 非拉丁语系本地直接判；拉丁语系保留上次的检测结果（由自动翻译时 Google 返回）
    // 不再做额外 API 调用（避免引入不稳定）
    for (let i = allRows.length - 1; i >= Math.max(0, allRows.length - 8); i--) {
      const row = allRows[i];
      if (isOutgoingMessage(row) || isSystemMessage(row)) continue;
      const t = extractMessageText(row);
      if (!t || t.length < 2) continue;

      // 含汉字 → 中文
      if (LanguageDetector.isChinese(t)) {
        state.lastIncomingLang = 'zh-CN';
        log('对方最近语言: 中文（含汉字）');
        break;
      }

      // 非拉丁字符集 → 本地直接判
      const local = LanguageDetector.detect(t);
      if (local !== 'latin' && local !== 'en') {
        state.lastIncomingLang = local;
        log(`对方最近语言（本地判）: ${local}`);
        break;
      }

      // 拉丁字母：保留上次的检测结果，跳出循环（避免误判）
      // 真实检测会在该消息被自动翻译时由 Google 返回并更新 state.lastIncomingLang
      if (state.lastIncomingLang && state.lastIncomingLang !== 'zh-CN') {
        log(`对方最近语言（拉丁字母，保留上次）: ${state.lastIncomingLang}`);
      } else {
        // 还没有任何检测结果，默认英语
        state.lastIncomingLang = 'en';
        log('对方最近语言: 默认英语（拉丁字母且无历史）');
      }
      break;
    }

    // 翻译所有未翻译的 incoming 消息
    let pending = 0;
    for (const row of allRows) {
      if (!isOutgoingMessage(row) && !isSystemMessage(row) && !isAlreadyTranslated(row)) {
        translateIncomingMessage(row);
        pending++;
      }
    }
    log(`本批次待翻译 ${pending} 条`);
    return pending;
  }

  // ====== 输入框工具栏 ======
  /**
   * 注入工具栏 — 使用多种手段确保按钮可点击：
   *   1. 用 mousedown + pointerdown 在 capture 阶段绑定（早于 WhatsApp 的合成事件）
   *   2. 在事件回调里立即 stopPropagation + preventDefault，避免被 WhatsApp 吞掉
   *   3. 同时绑定 click 作为兜底
   *   4. CSS 上设置高 z-index + pointer-events:auto + position:relative
   *   5. 注入成功后做点击自检，失败则换位置重试
   */
  function injectComposeToolbar() {
    // 已注入且按钮还在 DOM 中 → 跳过
    const existing = document.querySelector('.wa-tr-toolbar');
    if (existing) {
      // 校验按钮是否真的能响应（避免被 WhatsApp 移除/替换）
      if (existing.querySelector('.wa-tr-btn-translate')) {
        return;
      }
      existing.remove();
    }

    const footer = querySelectorAny(document, SEL.footer);
    if (!footer) {
      warn('未找到输入框底部，等待重试…');
      return;
    }

    // 移除任何残留
    document.querySelectorAll('.wa-tr-toolbar').forEach((n) => n.remove());

    const toolbar = document.createElement('div');
    toolbar.className = 'wa-tr-toolbar';
    // 用 DOM API 创建而非 innerHTML，避免被 CSP 拦截
    const buttonsWrap = document.createElement('div');
    buttonsWrap.className = 'wa-tr-buttons';

    const btnTranslate = createButton('翻译', 'wa-tr-btn wa-tr-btn-translate', '将当前输入框中的文字翻译为对方的语言', onTranslateClick);
    const btnReplace = createButton('替换', 'wa-tr-btn wa-tr-btn-replace', '用上方译文替换输入框中的内容', onReplaceClick);
    const btnPolish = createButton('润色', 'wa-tr-btn wa-tr-btn-polish', '调用 AI 润色输入框中的文字', onPolishClick);

    buttonsWrap.appendChild(btnTranslate);
    buttonsWrap.appendChild(btnReplace);
    buttonsWrap.appendChild(btnPolish);

    const preview = document.createElement('div');
    preview.className = 'wa-tr-preview';
    preview.setAttribute('data-empty', 'true');
    const hint = document.createElement('span');
    hint.className = 'wa-tr-preview-hint';
    hint.textContent = '点击「翻译」或「润色」后将在此显示结果，确认后点击「替换」应用';
    preview.appendChild(hint);

    toolbar.appendChild(buttonsWrap);
    toolbar.appendChild(preview);

    // 插入位置：footer 之后（输入框下面）
    try {
      footer.parentElement.insertBefore(toolbar, footer.nextSibling);
    } catch (e) {
      err('工具栏插入失败:', e.message);
      return;
    }

    state.buttonsInjected = true;
    log('✓ 工具栏注入成功，位置:', footer.parentElement.tagName);

    // 注入后 500ms 自检：工具栏是否还在 DOM 中
    setTimeout(() => {
      const stillThere = document.querySelector('.wa-tr-toolbar');
      if (!stillThere) {
        warn('工具栏在 500ms 后消失，可能被 WhatsApp 重新渲染清除，将重试');
        state.buttonsInjected = false;
        setTimeout(injectComposeToolbar, 1000);
      } else {
        log('✓ 工具栏自检通过');
      }
    }, 500);
  }

  /**
   * 创建按钮并绑定多种事件确保可点击
   * WhatsApp Web 用 React 合成事件 + 阻止冒泡，需要：
   *   - capture 阶段监听 mousedown/pointerdown（早于 React 的 onClick）
   *   - 立即 stopPropagation 防止冒泡到 WhatsApp 的事件处理
   *   - preventDefault 防止按钮触发 form 提交等
   */
  function createButton(label, className, title, handler) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.setAttribute('title', title);
    // 关键：禁用 WhatsApp 可能附加的事件干扰
    btn.setAttribute('data-wa-tr', '1');

    // 视觉按压反馈
    const onPress = (e) => {
      e.stopPropagation();
      e.preventDefault();
      e.stopImmediatePropagation();
      btn.classList.add('wa-tr-btn-active');
      log(`按钮按下: ${label}`);
    };
    const onRelease = (e) => {
      e.stopPropagation();
      e.preventDefault();
      e.stopImmediatePropagation();
      btn.classList.remove('wa-tr-btn-active');
    };
    const onActivate = (e) => {
      e.stopPropagation();
      e.preventDefault();
      e.stopImmediatePropagation();
      log(`按钮触发: ${label}`);
      try {
        handler();
      } catch (err2) {
        err(`按钮 ${label} 处理异常:`, err2);
      }
    };

    // 1) capture 阶段 mousedown（最关键，比 WhatsApp 的 onClick 早）
    btn.addEventListener('mousedown', onPress, true);
    btn.addEventListener('pointerdown', onPress, true);
    // 2) mouseup / pointerup
    btn.addEventListener('mouseup', onRelease, true);
    btn.addEventListener('pointerup', onRelease, true);
    // 3) click 兜底（capture + bubble 都监听）
    btn.addEventListener('click', onActivate, true);
    btn.addEventListener('click', onActivate, false);
    // 4) 触屏支持
    btn.addEventListener('touchstart', onPress, { passive: false, capture: true });
    btn.addEventListener('touchend', onActivate, { passive: false, capture: true });

    // 防止按钮被 WhatsApp 的全局事件吞掉
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        onActivate(e);
      }
    }, true);

    return btn;
  }

  function getComposeBox() {
    return querySelectorAny(document, SEL.composeBox);
  }

  /**
   * 从输入框提取文本（增强版）
   * WhatsApp Web 的 contenteditable 可能含 <span> 子节点、placeholder、零宽字符等
   */
  function getDraftText() {
    const box = getComposeBox();
    if (!box) {
      log('getDraftText: 输入框未找到');
      return '';
    }
    // 1) 优先 innerText（保留可见性，自动剔除隐藏元素）
    let txt = box.innerText || '';
    // 2) 回退到 textContent
    if (!txt.trim()) txt = box.textContent || '';
    // 3) 终极兜底：遍历所有 textNode
    if (!txt.trim()) {
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, null);
      let node;
      const parts = [];
      while ((node = walker.nextNode())) {
        if (node.textContent) parts.push(node.textContent);
      }
      txt = parts.join('');
    }
    // 清理零宽字符
    txt = txt.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    log('getDraftText 取到:', JSON.stringify(txt.slice(0, 60)));
    return txt;
  }

  function setDraftText(text) {
    const box = getComposeBox();
    if (!box) return;
    box.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(box);
    sel.removeAllRanges();
    sel.addRange(range);
    try {
      document.execCommand('insertText', false, text);
    } catch (_) {
      // execCommand 失败时回退到直接设置 textContent
      box.textContent = text;
      // 触发 input 事件让 WhatsApp 知道内容变了
      box.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
  }

  function setPreview(text, type, meta) {
    const preview = document.querySelector('.wa-tr-preview');
    if (!preview) return;
    preview.innerHTML = '';
    preview.removeAttribute('data-empty');
    preview.classList.remove('wa-tr-preview-error');

    if (type === 'error') {
      preview.classList.add('wa-tr-preview-error');
      preview.textContent = text;
    } else {
      const label = document.createElement('div');
      label.className = 'wa-tr-preview-label';
      if (type === 'translate' && meta) {
        label.textContent = `译文预览 · ${meta.srcName} → ${meta.targetName}`;
      } else {
        label.textContent = '润色预览';
      }
      preview.appendChild(label);
      const content = document.createElement('div');
      content.className = 'wa-tr-preview-content';
      content.textContent = text;
      preview.appendChild(content);
    }
    state.lastTranslation = text;
  }

  function setPreviewLoading(text) {
    const preview = document.querySelector('.wa-tr-preview');
    if (!preview) return;
    preview.innerHTML = '';
    preview.removeAttribute('data-empty');
    preview.classList.remove('wa-tr-preview-error');
    const loading = document.createElement('div');
    loading.className = 'wa-tr-preview-loading';
    loading.textContent = text;
    preview.appendChild(loading);
  }

  /**
   * 决定发送时的目标语言
   * 优先级：手动锁定 > 自动检测对方最近语言 > 默认英语
   * 检测到中文时回退到英语（中译中无意义）
   */
  function determineTargetLang() {
    // 1. 用户在 popup 中手动锁定了对方语言
    if (state.lockedTargetLang && state.lockedTargetLang !== 'auto') {
      log('使用手动锁定语言:', state.lockedTargetLang);
      return state.lockedTargetLang;
    }
    // 2. 自动检测对方最近语言
    if (state.defaultOutgoingLang && state.defaultOutgoingLang !== 'auto') {
      log('使用 popup 指定的发送语言:', state.defaultOutgoingLang);
      return state.defaultOutgoingLang;
    }
    if (state.lastIncomingLang) {
      let lang = state.lastIncomingLang;
      // 对方也是中文？回退到英语
      if (lang === 'zh-CN' || lang === 'zh-TW' || lang === 'zh') {
        log('对方最近消息为中文，目标语言回退为英语');
        return 'en';
      }
      log('使用对方最近语言作为翻译目标:', lang);
      return lang;
    }
    log('未检测到对方语言，默认翻译为英语');
    return 'en';
  }

  // ====== 按钮事件 ======
  async function onTranslateClick() {
    if (state.processing) return;
    const draft = getDraftText();
    log('点击翻译，输入框内容:', JSON.stringify(draft.slice(0, 80)));
    if (!draft) {
      setPreview('输入框为空，请先输入要翻译的内容', 'error');
      return;
    }
    state.processing = true;
    const targetLang = determineTargetLang();
    const targetName = LanguageDetector.toChineseName(targetLang);
    setPreviewLoading(`正在翻译 [自动检测 → ${targetName}]…`);

    try {
      // 一次 API 调用：Google 翻译 sl=auto，自动检测源语言
      const result = await Translator.translateFromChinese(draft, targetLang);
      const srcLang = result.sourceLang;
      const srcName = LanguageDetector.toChineseName(srcLang);
      log(`翻译完成，源语言=${srcName} 目标语言=${targetName}`);

      // 源语言与目标语言相同 → 提示
      if (srcLang === targetLang) {
        setPreview(`源语言(${srcName})与目标语言(${targetName})相同，无需翻译。若对方语言检测有误，请在扩展弹窗中手动锁定对方语言。`, 'error');
      } else {
        setPreview(result.text, 'translate', { srcName, targetName });
      }
    } catch (e) {
      setPreview(`翻译失败：${e.message}`, 'error');
      state.lastError = e.message;
    } finally {
      state.processing = false;
    }
  }

  function onReplaceClick() {
    if (!state.lastTranslation) {
      setPreview('没有可替换的内容，请先点击「翻译」或「润色」', 'error');
      return;
    }
    log('点击替换，新内容:', state.lastTranslation);
    setDraftText(state.lastTranslation);
  }

  async function onPolishClick() {
    if (state.processing) return;
    const draft = getDraftText();
    log('点击润色，输入框内容:', draft);
    if (!draft) {
      setPreview('输入框为空，请先输入要润色的内容', 'error');
      return;
    }
    state.processing = true;
    setPreviewLoading('正在润色…');
    try {
      const polished = await AI.polish(draft);
      setPreview(polished, 'polish');
    } catch (e) {
      setPreview(`润色失败：${e.message}`, 'error');
      state.lastError = e.message;
    } finally {
      state.processing = false;
    }
  }

  // ====== 节流扫描 ======
  let scanTimer = null;
  let lastScanTime = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const now = Date.now();
      if (now - lastScanTime < 200) {
        scheduleScan();
        return;
      }
      lastScanTime = now;
      scanMessages();
      // 每次扫描都校验工具栏是否还在，被清除就重新注入
      const toolbarExists = document.querySelector('.wa-tr-toolbar');
      if (!toolbarExists) {
        state.buttonsInjected = false;
        injectComposeToolbar();
      }
    }, 400);
  }

  // ====== URL 切换检测（WhatsApp Web 是 SPA）======
  let lastUrl = location.href;
  function checkUrlChange() {
    if (location.href !== lastUrl) {
      log('URL 变化:', lastUrl, '->', location.href);
      lastUrl = location.href;
      // 切换对话时重置状态
      state.buttonsInjected = false;
      // 延迟扫描等新对话 DOM 加载
      setTimeout(() => {
        scanMessages();
        injectComposeToolbar();
      }, 800);
    }
  }

  const observer = new MutationObserver(() => {
    scheduleScan();
    checkUrlChange();
  });

  function startObserving() {
    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
    log('MutationObserver 已启动');
  }

  // ====== 消息监听 ======
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    log('收到消息:', msg?.type);
    if (msg?.type === 'SETTINGS_UPDATED') {
      if (msg.payload?.extensionSettings) {
        Object.assign(state, msg.payload.extensionSettings);
      }
    } else if (msg?.type === 'DIAGNOSE_REQUEST') {
      // 来自 popup 的诊断请求
      handleDiagnose().then((result) => {
        sendResponse(result);
      });
      return true; // 保持 sendResponse 异步
    } else if (msg?.type === 'PING') {
      sendResponse({
        ok: true,
        stats: state.stats,
        lastError: state.lastError,
        lastIncomingLang: state.lastIncomingLang,
        lockedTargetLang: state.lockedTargetLang,
        buttonsInjected: state.buttonsInjected
      });
      return true;
    }
  });

  async function handleDiagnose() {
    log('开始诊断…');
    const result = {
      injected: true,
      url: location.href,
      panelFound: !!querySelectorAny(document, SEL.messagePanel),
      footerFound: !!querySelectorAny(document, SEL.footer),
      composeBoxFound: !!querySelectorAny(document, SEL.composeBox),
      buttonsInjected: state.buttonsInjected,
      stats: state.stats,
      lastIncomingLang: state.lastIncomingLang,
      lastError: state.lastError,
      translateSources: await Translator.diagnose()
    };
    log('诊断结果:', result);
    return result;
  }

  // ====== 键盘快捷键（按钮点不动时的终极兜底）======
  // Alt+T = 翻译
  // Alt+R = 替换
  // Alt+P = 润色
  document.addEventListener('keydown', (e) => {
    if (!e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 't') {
      e.preventDefault();
      log('快捷键 Alt+T 触发翻译');
      onTranslateClick();
    } else if (key === 'r') {
      e.preventDefault();
      log('快捷键 Alt+R 触发替换');
      onReplaceClick();
    } else if (key === 'p') {
      e.preventDefault();
      log('快捷键 Alt+P 触发润色');
      onPolishClick();
    }
  }, true);

  // ====== 暴露调试接口 ======
  window.__WA_TR__ = {
    state,
    scan: scanMessages,
    inject: injectComposeToolbar,
    diagnose: handleDiagnose,
    translateText: (text, from, to) => Translator.translate(text, from, to),
    testSelector: (sel) => {
      const els = document.querySelectorAll(sel);
      console.log(`选择器 "${sel}" 匹配到 ${els.length} 个元素:`, els);
      return els.length;
    }
  };
  log('调试接口已暴露: window.__WA_TR__');
  log('可用方法: scan(), inject(), diagnose(), translateText(text, from, to), testSelector(sel)');

  // ====== 启动 ======
  chrome.storage.sync.get(['extensionSettings', 'aiSettings'], (result) => {
    if (result.extensionSettings) {
      Object.assign(state, result.extensionSettings);
      log('已加载扩展设置:', result.extensionSettings);
    }
    startObserving();
    // 首次扫描（延迟，等 WhatsApp Web 完全加载）
    let retryCount = 0;
    const tryInit = () => {
      retryCount++;
      log(`初始化尝试 #${retryCount}`);
      const pending = scanMessages();
      injectComposeToolbar();
      if ((!pending || pending === 0) && retryCount < 10) {
        setTimeout(tryInit, 1000);
      }
    };
    setTimeout(tryInit, 1500);
  });

  log('内容脚本初始化完成');
})();
