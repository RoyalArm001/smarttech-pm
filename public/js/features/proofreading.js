'use strict';

// Corrections run on the active editor only. No draft, user ID or message goes to a service.
(() => {
  const common = new Map(Object.entries({
    բարեվ: 'բարև', բարևվ: 'բարև', բարևձեզ: 'բարև ձեզ', բարեվձեզ: 'բարև ձեզ',
    շնորակալություն: 'շնորհակալություն', շնորհակալութուն: 'շնորհակալություն',
    շնորկալություն: 'շնորհակալություն', շնորակալ: 'շնորհակալ',
    խնդրումեմ: 'խնդրում եմ', խնդրումենք: 'խնդրում ենք', ուղարկելլ: 'ուղարկել',
    ինպես: 'ինչպես', ինչոր: 'ինչ-որ',
    վորովհետև: 'որովհետև', որովհետեվ: 'որովհետև', հնարվոր: 'հնարավոր',
    արաջադրանք: 'առաջադրանք', աշխտանք: 'աշխատանք', աշխատաք: 'աշխատանք',
    կարգաորումներ: 'կարգավորումներ', կարգաումներ: 'կարգավորումներ',
    կետադրութուն: 'կետադրություն', կեդադրություն: 'կետադրություն',
    կեդատրական: 'կետադրական', կեդադրական: 'կետադրական', կետատրական: 'կետադրական',
    սեխմել: 'սեղմել', սեխմեք: 'սեղմեք', սեխմեն: 'սեղմեն', գծիկիի: 'գծիկի',
    կձիկ: 'գծիկ', ուղակի: 'ուղղակի', ավտոմատատ: 'ավտոմատ',
    հայտնվիի: 'հայտնվի', կհատնվի: 'կհայտնվի', երեվալով: 'երևալով',
    ելեկտրոնային: 'էլեկտրոնային', համակարք: 'համակարգ', նամկը: 'նամակը',
    приветт: 'привет', привте: 'привет', превет: 'привет', првиет: 'привет',
    спосибо: 'спасибо', спсибо: 'спасибо', пожалуста: 'пожалуйста', пожалуйсто: 'пожалуйста',
    здравствуте: 'здравствуйте', здраствуйте: 'здравствуйте', севодня: 'сегодня',
    зделать: 'сделать', очен: 'очень', докумет: 'документ', ошипка: 'ошибка',
    правельно: 'правильно', вообщем: 'в общем', придти: 'прийти', извени: 'извини',
    teh: 'the', thier: 'their', recieve: 'receive', seperate: 'separate', mesage: 'message',
    helllo: 'hello', hlelo: 'hello', wrold: 'world', helo: 'hello', adress: 'address',
    becuase: 'because', tommorow: 'tomorrow', sucess: 'success', occured: 'occurred',
    sentance: 'sentence', langauge: 'language', acknowlege: 'acknowledge', alot: 'a lot',
    pleese: 'please', freind: 'friend', writting: 'writing', definately: 'definitely',
    mispelled: 'misspelled', spellling: 'spelling', speling: 'spelling', checkk: 'check',
  }));
  const allowed = new Set(('smarttech smarttechllc nextcloud webmail gmail github microsoft openai chatgpt ' +
    'claude telegram docker javascript api smtp imap mysql pdf android ios windows macos ' +
    'թեստ թեստային թեստավորում թեստավորել թարմացումներ օգտատեր օգտատիրոջ օգտատերերի ' +
    'փոստարկղ փոստարկղի ինտեգրում կարգավորումներ արհեստական շտկումներ ծրագրաշար').split(' '));
  const cast = (source, word) => source[0] === source[0].toUpperCase()
    ? word[0].toUpperCase() + word.slice(1) : word;
  const protectedText = /(?:https?:\/\/|www\.|mailto:|\b[\w.+-]+@|[#@])\S+|\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b(?:[/:?#]\S*)?|`[^`\n]*`|\b\w*[_\d]\w*\b/gi;

  function scan(value, guesses = new Map()) {
    const text = value.replace(protectedText, m => '\0'.repeat(m.length));
    const issues = [], words = new Set();
    const add = (start, raw, choices, auto = true, kind = 'spelling') => {
      issues.push({ start, end: start + raw.length, raw, choices, auto, kind });
    };
    for (const m of text.matchAll(/[\p{L}\p{M}\p{N}_'’՜՞՛-]+/gu)) {
      const raw = m[0], word = raw.toLowerCase();
      if (word.length < 3 || word.length > 36 || allowed.has(word) ||
          !/^(?:[ա-ֆև]+|[а-яё]+|[a-z]+)$/.test(word) ||
          raw.toUpperCase() === raw || raw.slice(1) !== word.slice(1)) continue;
      if (common.has(word)) {
        add(m.index, raw, [cast(raw, common.get(word))]);
        continue;
      }
      if (word.length < 4) continue;
      words.add(word);
      const found = guesses.get(word);
      if (found?.length) {
        // Unfamiliar names and ambiguous guesses always require a decision.
        const auto = raw === word && word.length >= 5 && found.length === 1 &&
          (/(.)\1/.test(word) && found[0].length < word.length ||
           [...word].sort().join('') === [...found[0]].sort().join(''));
        add(m.index, raw, found.map(w => cast(raw, w)), auto);
      }
    }

    // Match the whole separator so a missing space also has a visible hit target.
    const punctuation = (start, raw, next, auto = true) => {
      if (raw !== next) add(start, raw, [next], auto, 'punctuation');
    };
    for (const m of text.matchAll(/(?<![ \t])[ \t]*[,;!?։:․.՝…]+[ \t]*/gu)) {
      const raw = m[0], start = m.index, end = start + raw.length;
      const prev = text[start - 1] || '', next = text[end] || '';
      if (!/\p{L}/u.test(prev) || (next && !/[\p{L}\n]/u.test(next))) continue;
      let mark = raw.trim();
      if (/^[.,:]+$/.test(mark) && mark.length > 1 && mark !== '...') mark = mark[0];
      if (/[ա-ֆև]/i.test(prev) && mark === ':' && !next) mark = '։';
      if (/[ա-ֆև]/i.test(prev) && mark === '.' && (!next || /\s/.test(raw.at(-1)))) mark = '։';
      if (/[.․:]/.test(mark) && next && !/\s/.test(raw.at(-1))) continue;
      const space = next && next !== '\n' || /[ \t]$/.test(raw);
      punctuation(start, raw, mark + (space ? ' ' : ''), raw.trim() !== '..');
    }
    for (const m of text.matchAll(/(?<=\p{L}) {2,}(?=\p{L})/gu)) punctuation(m.index, m[0], ' ');
    for (const m of text.matchAll(/(?<=\p{L}) +(որ|եթե|որովհետև|սակայն|բայց|что|чтобы|если|потому что|но)(?= +\p{L})/giu)) {
      const left = text.slice(0, m.index).match(/\p{L}+$/u)?.[0].toLowerCase();
      if (!left || /^(?:քանի|այն|այնպես|նույնիսկ|կարծես|так|потому|для|даже)$/.test(left)) continue;
      // Underline the conjunction, including its leading space.
      punctuation(m.index, m[0], ', ' + m[1], /^(?:գիտեմ|գիտենք|եմ|ենք|խնդրում|ասաց|знаю|думаю|сказал)$/.test(left));
    }
    issues.sort((a, b) => a.start - b.start || b.end - a.end);
    const distinct = [];
    for (const item of issues) if (!distinct.length || distinct.at(-1).end <= item.start) distinct.push(item);
    return { issues: distinct, words: [...words] };
  }

  const scriptQuery = new URL(document.currentScript.src).search;
  const tr = value => window.AppI18n.translate(value);
  const mirror = document.createElement('div');
  const menu = document.createElement('div');
  mirror.className = 'proof-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  menu.className = 'proof-menu';
  menu.setAttribute('role', 'group');
  for (const node of [mirror, menu]) {
    node.dataset.noTranslate = '';
    if ('showPopover' in node) node.popover = 'manual';
  }
  function mount(node) {
    if (node.isConnected) return;
    (field.closest('dialog[open]') || document.body).append(node);
    node.showPopover?.();
  }

  let level = 'off', field, worker, revision = 0, timer, hideTimer, undo, composing = false;
  let checked = '', edited = false, applying = false, selected, previousSpellcheck;
  let beforeEdit, dirty;
  const ignored = new Set();
  const marks = new Map();
  const resize = new ResizeObserver(position);
  const eligible = el => el?.matches?.('textarea, input') && !el.readOnly && !el.disabled &&
    !el.closest('#login, [data-no-proof], [spellcheck="false"]') &&
    (el.tagName === 'TEXTAREA' || (el.type === 'text' &&
      el.matches('#wmCompSubject,#ndTitle,[name=title],[name=subject],[name=message],[name=description],[data-proof]'))) &&
    !/password|token|secret|credential|email|username|login|server|host|url|key|json|code|otp|hrnotes|signature/i.test(el.name + ' ' + el.id);

  function dismiss() {
    clearTimeout(hideTimer);
    selected = null;
    menu.remove();
    menu.replaceChildren();
  }
  function clearMarks() {
    dismiss();
    marks.clear();
    mirror.remove();
    mirror.replaceChildren();
  }
  function detach() {
    revision++;
    clearTimeout(timer);
    resize.disconnect();
    clearMarks();
    if (field) {
      if (previousSpellcheck === null) field.removeAttribute('spellcheck');
      else field.setAttribute('spellcheck', previousSpellcheck);
    }
    field = undo = beforeEdit = dirty = null;
    edited = composing = false;
    ignored.clear();
    checked = '';
  }

  function position() {
    if (!field || !mirror.isConnected) return;
    if (!field.isConnected || !field.getClientRects().length) return detach();
    if (checked !== field.value) return clearMarks();
    const rect = field.getBoundingClientRect();
    const style = getComputedStyle(field);
    for (const k of ['fontFamily','fontSize','fontWeight','fontStyle','fontStretch','lineHeight',
      'letterSpacing','wordSpacing','textTransform','textIndent','textAlign','direction','padding',
      'tabSize','whiteSpace','wordBreak','overflowWrap','fontKerning']) mirror.style[k] = style[k];
    Object.assign(mirror.style, {
      left: rect.left + field.clientLeft + 'px', top: rect.top + field.clientTop + 'px',
      width: field.clientWidth + 'px', height: field.clientHeight + 'px',
    });
    if (field.tagName === 'INPUT') {
      mirror.style.whiteSpace = 'pre';
      mirror.style.paddingBlock = '0';
      mirror.style.lineHeight = field.clientHeight + 'px';
    }
    mirror.scrollTop = field.scrollTop;
    mirror.scrollLeft = field.scrollLeft;
  }

  function paint(issues) {
    clearMarks();
    checked = field.value;
    let cursor = 0;
    for (const item of issues) {
      if (ignored.has(item.raw)) continue;
      mirror.append(checked.slice(cursor, item.start));
      const mark = document.createElement('span');
      mark.className = 'proof-error';
      mark.textContent = item.raw;
      marks.set(mark, item);
      mirror.append(mark);
      cursor = item.end;
    }
    if (!marks.size) return;
    mirror.append(checked.slice(cursor) + '\u200b');
    mount(mirror);
    position();
  }

  // Preserve caret, selection, scrolling and the application's draft/input handlers.
  function write(value, start, end, remember = true) {
    const el = field;
    if (el.maxLength >= 0 && value.length > el.maxLength) return false;
    const scroll = [el.scrollLeft, el.scrollTop];
    undo = remember ? { before: el.value, after: value, start: el.selectionStart, end: el.selectionEnd } : null;
    el.value = value;
    el.setSelectionRange(start, end);
    el.scrollTo(...scroll);
    applying = true;
    try { el.dispatchEvent(new Event('input', { bubbles: true })); }
    finally { applying = false; }
    return true;
  }

  function apply(items) {
    let value = field.value, start = field.selectionStart, end = field.selectionEnd;
    for (const item of items.slice().reverse()) {
      const replacement = item.choices[0];
      const shift = p => p <= item.start ? p : p < item.end ? item.start + replacement.length :
        p + replacement.length - item.raw.length;
      value = value.slice(0, item.start) + replacement + value.slice(item.end);
      start = shift(start);
      end = shift(end);
    }
    return write(value, start, end);
  }

  function review(results, finish = false) {
    if (!field || composing || !field.isConnected || !field.value || level === 'off') return;
    const { issues, words } = scan(field.value, results);
    if (level === 'high' && edited) {
      const changes = issues.filter(item => item.auto && !ignored.has(item.raw) &&
        dirty && dirty.value === field.value && item.end > dirty.start && item.start < dirty.end &&
        (finish || item.end < field.value.length || /\s$/.test(item.raw)) &&
        (finish || field.selectionStart < item.start || field.selectionStart >= item.end));
      if (changes.length && apply(changes)) {
        if (!finish && field && dirty) {
          // Keep a partially typed trailing word eligible when the user finishes it.
          const delta = field.value.length - dirty.value.length;
          dirty = { start: dirty.start, end: dirty.end + delta, value: field.value };
          schedule(true);
        }
        return;
      }
    }
    if (finish) return;
    paint(issues);
    if (!results && words.length && window.Worker) {
      if (!worker) {
        worker = new Worker('/proof-worker.js' + scriptQuery);
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !data.results.length || field?.value !== checked) return;
          const show = () => {
            if (data.id !== revision || field?.value !== checked) return;
            if (selected) timer = setTimeout(show, 250);
            else review(new Map(data.results));
          };
          show();
        };
      }
      worker.postMessage({ id: revision, words });
    }
  }
  function schedule(auto) {
    revision++;
    edited = auto;
    if (!auto && !composing) dirty = null;
    clearTimeout(timer);
    clearMarks();
    if (level !== 'off') timer = setTimeout(() => review(), 210);
  }

  function offer(mark, rect, keyboard = false) {
    if (checked !== field?.value || !marks.has(mark)) return;
    clearTimeout(hideTimer);
    if (selected === mark) return;
    dismiss();
    selected = mark;
    const item = marks.get(mark);
    const label = document.createElement('small');
    label.textContent = tr(item.kind === 'spelling' ? 'Орфография' : 'Пунктуация');
    menu.append(label);
    function action(text, fn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = text;
      btn.addEventListener('click', () => {
        if (!field?.isConnected || checked !== field.value || mark !== selected) return dismiss();
        field.focus({ preventScroll: true });
        fn();
        schedule(false);
      });
      menu.append(btn);
    }
    for (const choice of item.choices) {
      const visible = choice === ' ' ? tr('Один пробел')
        : item.kind === 'punctuation' ? choice.replaceAll(' ', '␣') : choice;
      action(visible, () => apply([{ ...item, choices: [choice] }]));
    }
    action(tr('Пропустить'), () => ignored.add(item.raw));
    mount(menu);
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = Math.max(6, Math.min(rect.left, innerWidth - width - 6)) + 'px';
    menu.style.top = (rect.top > height + 8 ? rect.top - height - 4 :
      Math.max(4, Math.min(innerHeight - height - 6, rect.bottom + 4))) + 'px';
    if (keyboard) menu.querySelector('button').focus();
  }

  function point(event) {
    if (!field || !marks.size) return;
    if (menu.contains(event.target)) { clearTimeout(hideTimer); return; }
    if (event.target === field) {
      for (const mark of marks.keys()) {
        for (const r of mark.getClientRects()) {
          if (event.clientX >= r.left - 1 && event.clientX <= r.right + 1 &&
              event.clientY >= r.top - 2 && event.clientY <= r.bottom + 4) return offer(mark, r);
        }
      }
    }
    if (selected) { clearTimeout(hideTimer); hideTimer = setTimeout(dismiss, 240); }
  }
  menu.addEventListener('mousedown', event => event.preventDefault());
  document.addEventListener('pointermove', point, true);
  document.addEventListener('click', point, true);
  document.addEventListener('focusin', ({ target }) => {
    if (target === field || menu.contains(target)) return;
    detach();
    if (!eligible(target) || !level) return;
    field = target;
    previousSpellcheck = field.getAttribute('spellcheck');
    field.spellcheck = false;
    resize.observe(field);
    schedule(false);
  });
  document.addEventListener('focusout', event => {
    if (!field || (event.target !== field && !menu.contains(event.target)) ||
        menu.contains(event.relatedTarget) || event.relatedTarget === field) return;
    if (level === 'high' && edited) review(undefined, true);
    detach();
  });
  // Only auto-correct the edited passage. Replies may contain older quoted messages.
  document.addEventListener('beforeinput', event => {
    if (event.target !== field || applying || level !== 'high') return;
    beforeEdit = { start: field.selectionStart, end: field.selectionEnd, value: field.value };
  }, true);
  document.addEventListener('input', event => {
    if (event.target !== field || applying) return;
    undo = null;
    if (level === 'high' && beforeEdit) {
      const { start, end, value } = beforeEdit;
      const delta = field.value.length - value.length;
      const extend = dirty && dirty.value === value && start <= dirty.end && end >= dirty.start;
      dirty = {
        start: extend ? Math.min(start, dirty.start) : start,
        end: (extend ? Math.max(end, dirty.end) : end) + delta,
        value: field.value,
      };
    } else dirty = null;
    beforeEdit = null;
    schedule(!event.isComposing && !event.inputType?.startsWith('delete') && event.inputType !== 'historyUndo');
  }, true);
  document.addEventListener('compositionstart', e => {
    if (e.target === field) { composing = true; schedule(false); }
  }, true);
  document.addEventListener('compositionend', e => {
    if (e.target === field) { composing = false; schedule(true); }
  }, true);
  document.addEventListener('keydown', e => {
    if (!field || composing || e.isComposing) return;
    if (e.key === 'Escape' && selected) {
      e.preventDefault(); e.stopPropagation();
      field.focus({ preventScroll: true }); dismiss();
    } else if (e.target === field) {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && undo?.after === field.value) {
        e.preventDefault();
        write(undo.before, undo.start, undo.end, false);
        schedule(false);
      } else if (e.altKey && e.key === 'ArrowDown' && marks.size) {
        e.preventDefault();
        const mark = [...marks].find(([, i]) => i.end >= field.selectionStart)?.[0] || marks.keys().next().value;
        offer(mark, mark.getBoundingClientRect(), true);
      } else if (e.key === 'Enter' && level === 'high' && edited) {
        review(undefined, true);
        schedule(false);
      }
    }
  }, true);
  window.addEventListener('resize', position);
  document.addEventListener('scroll', e => {
    if (!field || e.target === mirror || e.target === menu) return;
    dismiss();
    position();
  }, true);
  window.SmartTechProof = {
    configure(next) {
      if (next === level) return;
      detach();
      level = next;
      if (!level || level === 'off') { worker?.terminate(); worker = null; }
    },
  };
})();
