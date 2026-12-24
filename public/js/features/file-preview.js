/* Internal previews render bytes, never an embedded browser PDF/plugin or document script. */
(() => {
  let currentClose = null;
  const tr = s => window.AppI18n?.translate(s) || s;
  const safeUrl = value => {
    const u = new URL(value, location.origin);
    if (u.origin !== location.origin || !u.pathname.startsWith('/api/')) throw new Error('Invalid preview address');
    return u.href;
  };
  const reportPreviewIncident = (message, code = 'PREVIEW_ERROR') => {
    try {
      const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
      const headers = { 'Content-Type': 'application/json' };
      if (m?.[1]) headers['X-CSRF-Token'] = decodeURIComponent(m[1]);
      fetch('/api/v1/incidents/client-report', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({
          component: 'preview',
          category: 'preview_error',
          severity: 'medium',
          message: String(message || 'File preview failed').slice(0, 300),
          errorCode: String(code || 'PREVIEW_ERROR').slice(0, 64),
        }),
      }).catch(() => {});
    } catch { /* ignore */ }
  };
  async function open({ name = '', mimeType = '', url = '', file = null, download = null }) {
    currentClose?.();
    const dialog = document.createElement('dialog');
    dialog.className = 'file-preview-dialog';
    const title = document.createElement('h3'); title.textContent = name;
    title.setAttribute('data-no-translate', '');
    title.id = 'filePreviewTitle'; dialog.setAttribute('aria-labelledby', title.id);
    const toolbar = document.createElement('div'); toolbar.className = 'file-preview-toolbar';
    const stage = document.createElement('div'); stage.className = 'file-preview-content';
    const status = document.createElement('p'); status.setAttribute('role', 'status');
    dialog.append(title, toolbar, status, stage); document.body.append(dialog);
    const controller = new AbortController();
    let closed = false, task, pdf, page = 1, scale = 1, rendering = null, revision = 0;
    const button = (label, fn, description = label) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm';
      b.textContent = tr(label); b.setAttribute('aria-label', tr(description)); b.title = tr(description); b.onclick = fn; toolbar.append(b); return b;
    };
    const label = document.createElement('span');
    const previous = button('←', () => { if (page > 1) { page--; render(); } }, 'Предыдущая страница');
    toolbar.append(label);
    const next = button('→', () => { if (pdf && page < pdf.numPages) { page++; render(); } }, 'Следующая страница');
    button('−', () => { scale = Math.max(.25, scale / 1.25); render(); }, 'Уменьшить');
    button('+', () => { scale = Math.min(4, scale * 1.25); render(); }, 'Увеличить');
    button('⛶', async () => {
      // CSS expansion is also available on devices without the Fullscreen API.
      dialog.classList.toggle('file-preview-expanded');
      try { if (document.fullscreenElement) await document.exitFullscreen(); else await dialog.requestFullscreen?.(); } catch { /* expanded dialog remains usable */ }
    }, 'Полноэкранный просмотр');
    if (download) button('Скачать', () => { if (typeof download === 'function') download(); else { const a=document.createElement('a'); a.href=safeUrl(download); a.download=''; a.click(); } });
    if (!window.SmartTechDialog) button('Закрыть', () => dialog.close());
    const cleanup = () => {
      if (closed) return; closed = true; controller.abort(); rendering?.cancel();
      window.removeEventListener('resize', onResize);
      clearTimeout(resizeTimer);
      task?.destroy()?.catch(() => {}); dialog.remove();
      if (currentClose === close) currentClose = null;
    };
    const close = () => { if (dialog.open) dialog.close(); cleanup(); };
    currentClose = close;
    dialog._requestClose = close;
    dialog.addEventListener('close', cleanup, {once:true});
    dialog.showModal();
    status.textContent = tr('Загрузка…');
    let image = null;
    const fitImage = () => {
      if (!image || !image.naturalWidth) return;
      const fit = Math.min(1, Math.max(200, (stage.clientWidth || 320) - 24) / image.naturalWidth);
      image.width = Math.max(1, Math.round(image.naturalWidth * fit * scale));
    };
    async function render() {
      const id = ++revision;
      previous.disabled = !pdf || page <= 1; next.disabled = !pdf || page >= pdf.numPages;
      if (image) { fitImage(); return; }
      const text = stage.querySelector('pre');
      if (text) { text.style.fontSize = `${scale}em`; return; }
      if (!pdf || closed) return;
      try {
        rendering?.cancel();
        const p = await pdf.getPage(page);
        if (closed || id !== revision) return;
        const base = p.getViewport({scale:1});
        const fit = Math.min(1, Math.max(240, (stage.clientWidth || 320) - 24) / base.width);
        const viewport = p.getViewport({scale:scale * fit});
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        canvas.setAttribute('aria-label', `${page} / ${pdf.numPages}`);
        stage.replaceChildren(canvas); label.textContent = `${page} / ${pdf.numPages}`;
        rendering = p.render({canvasContext:canvas.getContext('2d'),viewport});
        await rendering.promise;
        if (!closed && id === revision) status.textContent = '';
      } catch (e) { if (!closed && e.name !== 'RenderingCancelledException') status.textContent = tr('Не удалось открыть файл для просмотра.'); }
    }
    let resizeTimer = null;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (!closed && (pdf || image)) render(); }, 80);
    };
    window.addEventListener('resize', onResize);

    const renderUnsupported = (hint = '') => {
      status.textContent = '';
      const box = document.createElement('div');
      box.className = 'file-preview-unsupported';
      const msg = document.createElement('p');
      msg.textContent = hint || tr('Предпросмотр для этого формата недоступен. Откройте или скачайте файл.');
      const meta = document.createElement('p');
      meta.className = 'sub';
      meta.setAttribute('data-no-translate', '');
      meta.textContent = [name, mimeType || null].filter(Boolean).join(' · ');
      box.append(msg, meta);
      if (download) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn primary sm';
        dlBtn.textContent = tr('Скачать');
        dlBtn.onclick = () => {
          if (typeof download === 'function') download();
          else { const a = document.createElement('a'); a.href = safeUrl(download); a.download = ''; a.click(); }
        };
        box.append(dlBtn);
      }
      stage.replaceChildren(box);
    };

    try {
      let blob = file;
      if (!blob) {
        const response = await fetch(safeUrl(url), {credentials:'same-origin',redirect:'error',cache:'no-store',signal:controller.signal});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = await response.blob();
      }
      if (closed) return;
      const rawMime = (blob.type || mimeType || '').toLowerCase().split(';')[0].trim();
      const effectiveMime = rawMime === 'application/octet-stream' ? '' : rawMime;
      if (effectiveMime === 'application/pdf' || /\.pdf$/i.test(name)) {
        const lib = await import('/pdfjs.js');
        if (closed) return;
        lib.GlobalWorkerOptions.workerSrc = '/pdfjs-worker.js';
        task = lib.getDocument({data:new Uint8Array(await blob.arrayBuffer()),isEvalSupported:false,disableFontFace:true,isOffscreenCanvasSupported:false,useSystemFonts:true});
        task.onPassword = () => { renderUnsupported(); task.destroy().catch(()=>{}); };
        pdf = await task.promise; await render();
      } else if (/^image\/(png|jpeg|gif|webp|bmp|avif)$/.test(effectiveMime) || (!effectiveMime && /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name))) {
        image = document.createElement('img'); image.alt = name;
        // data: images are already allowed by the existing CSP; no blob: relaxation.
        const reader = new FileReader();
        reader.onload = () => {
          if (closed) return;
          image.onload = () => { if (!closed) fitImage(); };
          image.onerror = () => { if (!closed) renderUnsupported(tr('Не удалось открыть файл для просмотра.')); };
          image.src = reader.result;
          stage.replaceChildren(image);
          status.textContent = '';
        };
        reader.onerror = () => renderUnsupported();
        reader.readAsDataURL(blob);
      } else if (/^text\//.test(effectiveMime) || effectiveMime === 'application/json' || /\.(txt|csv|json|md|log)$/i.test(name)) {
        const pre = document.createElement('pre'); pre.setAttribute('data-no-translate', '');
        pre.textContent = await blob.slice(0,65536).text();
        if (!closed) {
          stage.replaceChildren(pre);
          status.textContent = blob.size > 65536 ? tr('Показаны только первые 64 КБ текста.') : '';
        }
      } else renderUnsupported();
      previous.disabled = !pdf || page <= 1; next.disabled = !pdf || page >= pdf.numPages;
    } catch (e) {
      if (!closed) {
        status.textContent = tr('Не удалось открыть файл для просмотра.');
        reportPreviewIncident(e?.message || 'File preview open failed', 'PREVIEW_OPEN_ERROR');
      }
    }
  }
  window.SmartTechFilePreview = { open };
})();
