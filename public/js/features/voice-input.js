'use strict';
/* Smart Tech PM — Browser Voice-to-Text Dictation Controller (Web Speech API, offline-safe local UI) */
(function initSmartTechVoiceInput() {
  const STORAGE_LANG_KEY = 'smarttech-voice-lang';
  const SPEECH_LANGS = [
    { code: 'hy-AM', shortLabel: 'Հայ', title: 'Հայերեն (hy-AM)' },
    { code: 'ru-RU', shortLabel: 'Рус', title: 'Русский (ru-RU)' },
    { code: 'en-US', shortLabel: 'Eng', title: 'English (en-US)' },
  ];
  const VALID_CODES = new Set(SPEECH_LANGS.map(x => x.code));
  const MIC_SVG = '<svg class="ui-ico st-voice-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2"/><path d="M12 19v3"/><path d="M8 22h8"/></svg>';
  const STOP_SVG = '<svg class="ui-ico st-voice-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';

  let activeController = null;

  function getSpeechRecognitionCtor() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isVoiceSupported() {
    return Boolean(getSpeechRecognitionCtor() && window.isSecureContext !== false);
  }

  function defaultSpeechLang() {
    try {
      const saved = localStorage.getItem(STORAGE_LANG_KEY);
      if (saved && VALID_CODES.has(saved)) return saved;
    } catch { /* ignore storage errors */ }
    const uiLang = String(window.AppI18n?.language || 'ru').toLowerCase();
    if (uiLang === 'am' || uiLang === 'hy') return 'hy-AM';
    if (uiLang === 'en') return 'en-US';
    return 'ru-RU';
  }

  function saveSpeechLang(code) {
    if (!VALID_CODES.has(code)) return;
    try { localStorage.setItem(STORAGE_LANG_KEY, code); } catch { /* ignore */ }
  }

  function tr(key) {
    if (window.AppI18n && typeof window.AppI18n.translate === 'function') {
      return window.AppI18n.translate(key);
    }
    return key;
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function insertTextAtCursor(textarea, rawChunk) {
    if (!textarea || !rawChunk) return;
    const cleaned = String(rawChunk).replace(/\s+/g, ' ').trim();
    if (!cleaned) return;

    const val = String(textarea.value || '');
    const hasSel = typeof textarea.selectionStart === 'number' && typeof textarea.selectionEnd === 'number';
    const start = hasSel ? textarea.selectionStart : val.length;
    const end = hasSel ? textarea.selectionEnd : val.length;
    const before = val.slice(0, start);
    const after = val.slice(end);

    const prevChar = before.slice(-1);
    const nextChar = after.slice(0, 1);
    const startsWithPunct = /^[,.;:!?։՝\)\]\}]/.test(cleaned);
    const needsLeadingSpace = Boolean(prevChar && !/[\s(\[{«"']/.test(prevChar) && !startsWithPunct);
    const needsTrailingSpace = Boolean(nextChar && !/[\s.,;:!?։՝)\]}»"']/.test(nextChar));
    let insertion = `${needsLeadingSpace ? ' ' : ''}${cleaned}${needsTrailingSpace ? ' ' : ''}`;

    const maxLen = Number(textarea.maxLength || 0);
    if (maxLen > 0) {
      const avail = Math.max(0, maxLen - (before.length + after.length));
      if (avail <= 0) return;
      if (insertion.length > avail) insertion = insertion.slice(0, avail);
    }

    textarea.value = before + insertion + after;
    const caret = before.length + insertion.length;
    try {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(caret, caret);
    } catch { /* ignore focus errors on detached elements */ }
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function stopAll() {
    if (activeController) {
      activeController.stop();
    }
  }

  /**
   * Attaches Voice-to-Text dictation controls cleanly to any textarea / button / status host.
   * Safe when browser lacks Web Speech API: renders a tooltipped button that notifies clearly when clicked.
   */
  function attach({ button, textarea, statusHost = null, toast = null, compact = false } = {}) {
    if (!button || !textarea) return null;

    let speechLang = defaultSpeechLang();
    let recognition = null;
    let isListening = false;
    let stoppedByUser = false;
    let fatalError = false;
    let committedResultIdx = -1;
    let restartTimer = null;
    let noSpeechStreak = 0;
    let interimText = '';

    const notify = (msg, isError = false) => {
      if (typeof toast === 'function') toast(msg, isError);
      else if (typeof window.toast === 'function') window.toast(msg, isError);
    };

    const syncButtonVisual = () => {
      const supported = isVoiceSupported();
      button.classList.toggle('is-recording', isListening);
      button.classList.toggle('is-unsupported', !supported);
      button.setAttribute('aria-pressed', isListening ? 'true' : 'false');
      const tip = !supported
        ? tr('Голосовой ввод не поддерживается в этом браузере или требует HTTPS')
        : (isListening ? tr('Остановить запись') : tr('Голосовой ввод (диктовка)'));
      button.title = tip;
      button.setAttribute('aria-label', tip);
      if (compact) {
        button.innerHTML = isListening ? STOP_SVG : MIC_SVG;
      } else {
        button.innerHTML = `${isListening ? STOP_SVG : MIC_SVG}<span>${escHtml(isListening ? tr('Остановить запись') : tr('Голосовой ввод'))}</span>`;
      }
    };

    const renderStatusBar = () => {
      if (!statusHost) return;
      if (!isListening) {
        statusHost.hidden = true;
        statusHost.innerHTML = '';
        return;
      }
      const statusLabel = interimText
        ? `<span class="st-voice-interim" data-no-translate>${escHtml(interimText)}</span>`
        : `<span class="st-voice-hint">${escHtml(tr('Говорите…'))}</span>`;
      statusHost.hidden = false;
      statusHost.innerHTML = `
        <div class="st-voice-bar" role="status" aria-live="polite">
          <div class="st-voice-state">
            <span class="st-voice-dot" aria-hidden="true"></span>
            ${statusLabel}
          </div>
          <div class="st-voice-tools">
            <div class="st-voice-langs" role="group" aria-label="${escHtml(tr('Язык распознавания'))}">
              ${SPEECH_LANGS.map(l => `<button type="button" class="st-voice-lang ${speechLang === l.code ? 'is-active' : ''}" data-voice-lang="${l.code}" title="${escHtml(l.title)}" data-no-translate>${escHtml(l.shortLabel)}</button>`).join('')}
            </div>
            <button type="button" class="st-voice-stop" title="${escHtml(tr('Остановить запись'))}" aria-label="${escHtml(tr('Остановить запись'))}">${STOP_SVG}</button>
          </div>
        </div>
      `;
      statusHost.querySelectorAll('[data-voice-lang]').forEach(btn => {
        btn.onclick = () => {
          const next = btn.dataset.voiceLang;
          if (!next || next === speechLang) return;
          speechLang = next;
          saveSpeechLang(next);
          interimText = '';
          if (isListening) restartRecognitionImmediate();
          else renderStatusBar();
        };
      });
      const stopBtn = statusHost.querySelector('.st-voice-stop');
      if (stopBtn) stopBtn.onclick = () => stop();
    };

    const clearTimers = () => {
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
    };

    const cleanupRecognition = () => {
      if (!recognition) return;
      const cur = recognition;
      recognition = null;
      cur.onstart = null;
      cur.onresult = null;
      cur.onerror = null;
      cur.onend = null;
      try { cur.abort(); } catch { /* ignore */ }
    };

    const stop = () => {
      stoppedByUser = true;
      fatalError = false;
      noSpeechStreak = 0;
      interimText = '';
      clearTimers();
      isListening = false;
      if (recognition) {
        const cur = recognition;
        try { cur.stop(); } catch { /* ignore */ }
        setTimeout(() => { if (recognition === cur) cleanupRecognition(); }, 180);
      }
      if (activeController === controller) activeController = null;
      syncButtonVisual();
      renderStatusBar();
    };

    const startEngine = () => {
      clearTimers();
      cleanupRecognition();
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor || window.isSecureContext === false) {
        isListening = false;
        syncButtonVisual();
        renderStatusBar();
        notify(tr('Голосовой ввод не поддерживается в этом браузере или требует HTTPS'), true);
        return;
      }
      if (!textarea.isConnected) {
        stop();
        return;
      }

      committedResultIdx = -1;
      interimText = '';
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.lang = speechLang;

      rec.onstart = () => {
        if (stoppedByUser || activeController !== controller) return;
        isListening = true;
        syncButtonVisual();
        renderStatusBar();
      };

      rec.onresult = event => {
        if (!textarea.isConnected || activeController !== controller) {
          stop();
          return;
        }
        noSpeechStreak = 0;
        const results = event.results || [];
        let finalJoined = '';
        let interimJoined = '';
        const fromIdx = Math.max(0, Number(event.resultIndex || 0));
        for (let i = fromIdx; i < results.length; i++) {
          const item = results[i];
          const alt = item?.[0]?.transcript || '';
          if (!alt) continue;
          if (item.isFinal) {
            if (i > committedResultIdx) {
              committedResultIdx = i;
              finalJoined += (finalJoined ? ' ' : '') + alt.trim();
            }
          } else {
            interimJoined += (interimJoined ? ' ' : '') + alt.trim();
          }
        }
        if (finalJoined) {
          insertTextAtCursor(textarea, finalJoined);
        }
        interimText = interimJoined;
        renderStatusBar();
      };

      rec.onerror = event => {
        const code = String(event?.error || '').toLowerCase();
        if (code === 'aborted') return;
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          fatalError = true;
          stop();
          notify(tr('Доступ к микрофону запрещён. Разрешите микрофон в настройках браузера.'), true);
          return;
        }
        if (code === 'audio-capture') {
          fatalError = true;
          stop();
          notify(tr('Микрофон не найден на этом устройстве'), true);
          return;
        }
        if (code === 'network') {
          fatalError = true;
          stop();
          notify(tr('Ошибка сети при распознавании речи'), true);
          return;
        }
        if (code === 'no-speech') {
          noSpeechStreak += 1;
          if (noSpeechStreak >= 2) {
            fatalError = true;
            stop();
            notify(tr('Речь не распознана. Попробуйте говорить ближе к микрофону.'), true);
          }
        }
      };

      rec.onend = () => {
        if (recognition === rec) recognition = null;
        if (stoppedByUser || fatalError || activeController !== controller || !textarea.isConnected) {
          if (isListening) {
            isListening = false;
            interimText = '';
            if (activeController === controller) activeController = null;
            syncButtonVisual();
            renderStatusBar();
          }
          return;
        }
        // Keep dictation running seamlessly when browser closes a continuous phrase segment.
        restartTimer = setTimeout(() => {
          if (!stoppedByUser && !fatalError && activeController === controller && textarea.isConnected) {
            startEngine();
          }
        }, 120);
      };

      recognition = rec;
      isListening = true;
      syncButtonVisual();
      renderStatusBar();
      try {
        rec.start();
      } catch (err) {
        cleanupRecognition();
        stop();
        notify(err?.message || tr('Голосовой ввод не поддерживается в этом браузере или требует HTTPS'), true);
      }
    };

    const restartRecognitionImmediate = () => {
      stoppedByUser = false;
      fatalError = false;
      cleanupRecognition();
      startEngine();
    };

    const start = () => {
      if (!isVoiceSupported()) {
        notify(tr('Голосовой ввод не поддерживается в этом браузере или требует HTTPS'), true);
        return;
      }
      if (activeController && activeController !== controller) {
        activeController.stop();
      }
      stoppedByUser = false;
      fatalError = false;
      noSpeechStreak = 0;
      speechLang = defaultSpeechLang();
      activeController = controller;
      startEngine();
    };

    const toggle = () => {
      if (isListening) stop();
      else start();
    };

    const controller = {
      start,
      stop,
      toggle,
      reset() {
        stop();
      },
      isActive() { return isListening; },
    };

    button.addEventListener('click', toggle);
    syncButtonVisual();
    return controller;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopAll();
  });
  window.addEventListener('pagehide', stopAll);
  window.addEventListener('hashchange', () => {
    if (activeController) {
      // Allow immediate render cycle, then ensure orphaned inputs stop cleanly.
      setTimeout(() => {
        if (activeController && !activeController.isActive()) return;
        const activeBtn = document.querySelector('.st-voice-btn.is-recording');
        if (!activeBtn || !activeBtn.isConnected) stopAll();
      }, 60);
    }
  });

  window.SmartTechVoiceInput = Object.freeze({
    isSupported: isVoiceSupported,
    attach,
    stopAll,
    getSpeechLangs: () => SPEECH_LANGS.map(l => ({ ...l })),
  });
})();
