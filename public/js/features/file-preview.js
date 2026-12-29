/* Internal previews render bytes, never an embedded browser PDF/plugin or document script. */
(() => {
  const MAX_BYTES = 15 * 1024 * 1024;
  function kind(mime, name) {
    const type = String(mime || '').split(';')[0].trim().toLowerCase();
    const ext = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    if (['csv','xls','xlsx','docx','pdf'].includes(ext)) return ext;
    if (['txt','json','md','log'].includes(ext)) return 'text';
    if (['png','jpg','jpeg','gif','webp','bmp','avif'].includes(ext)) return 'image';
    if (type === 'application/vnd.ms-excel') return 'xls';
    if (type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
    if (type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    if (type === 'application/pdf') return 'pdf';
    if (['text/csv','application/csv'].includes(type)) return 'csv';
    if (/^image\/(png|jpeg|gif|webp|bmp|avif)$/.test(type)) return 'image';
    return type.startsWith('text/') || type === 'application/json' ? 'text' : '';
  }

  async function boundedBlob(response) {
    if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new RangeError();
    const parts = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new RangeError();
      parts.push(chunk);
    }
    return new Blob(parts, { type: response.headers.get('content-type') || '' });
  }

  // Reject mislabeled active content and oversized raster dimensions before decoding.
  async function raster(blob) {
    const data = new DataView(await blob.slice(0, 256 * 1024).arrayBuffer());
    const byte = i => data.getUint8(i);
    const tag = i => String.fromCharCode(byte(i), byte(i+1), byte(i+2), byte(i+3));
    const valid = (w,h) => w && h && w * h <= 32000000;
    if (data.getUint32(0) === 0x89504e47 && tag(12) === 'IHDR') return valid(data.getUint32(16),data.getUint32(20));
    if (tag(0) === 'GIF8') return valid(data.getUint16(6,true),data.getUint16(8,true));
    if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
      if (tag(12) === 'VP8X') return valid(1+(data.getUint32(24,true)&0xffffff),1+(data.getUint32(27,true)&0xffffff));
      if (tag(12) === 'VP8 ') return valid(data.getUint16(26,true)&16383,data.getUint16(28,true)&16383);
      if (tag(12) === 'VP8L') {
        const bits = data.getUint32(21,true);
        return valid(1+(bits&16383),1+((bits>>>14)&16383));
      }
    }
    if (data.getUint16(0) === 0xffd8) {
      for (let i = 2; i + 9 < data.byteLength && byte(i) === 255;) {
        const marker = byte(++i);
        if (marker === 255) continue;
        if (marker >= 192 && marker <= 207 && ![196,200,204].includes(marker))
          return valid(data.getUint16(i+4),data.getUint16(i+6));
        i += 1 + data.getUint16(i+1);
      }
    }
    if (data.getUint16(0) === 0x424d) return valid(data.getUint32(18,true),Math.abs(data.getInt32(22,true)));
    return tag(4) === 'ftyp' && ['avif','avis'].includes(tag(8));
  }

  function wordText(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'document') throw new Error();
    const text = [];
    for (const node of doc.getElementsByTagName('*')) {
      if (node.localName === 'p') text.push('\n');
      if (node.localName === 'tab') text.push('\t');
      if (node.localName === 'br') text.push('\n');
      if (node.localName === 't' && !node.childElementCount) text.push(node.textContent);
    }
    if (!text.join('').trim()) throw new Error();
    return text.join('').trim();
  }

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
  async function open({ name = '', mimeType = '', url = '', file = null, download = null, item = {} }) {
    currentClose?.();
    if (file && !download) download = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    let worker, deadline;
    const details = document.createElement('div');
    details.className = 'sub file-preview-details';
    details.setAttribute('data-no-translate', '');
    const describe = (size, type) => {
      const meta = item.meta || {};
      const date = item.createdAt && new Date(item.createdAt);
      details.textContent = [
        name.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase() || type,
        size ? Number(size).toLocaleString() + ' B' : '',
        item.uploaderName || item.attachedByName || item.ownerName,
        date && !isNaN(date) ? date.toLocaleString() : item.createdAt,
        meta.title, meta.description, meta.tags?.join(', '), meta.comment,
      ].filter(Boolean).join(' · ');
    };
    describe(file?.size || item.sizeBytes, mimeType);
    const dialog = document.createElement('dialog');
    dialog.className = 'file-preview-dialog';
    const title = document.createElement('h3'); title.textContent = name;
    title.setAttribute('data-no-translate', '');
    title.id = 'filePreviewTitle'; dialog.setAttribute('aria-labelledby', title.id);
    const toolbar = document.createElement('div'); toolbar.className = 'file-preview-toolbar';
    const stage = document.createElement('div'); stage.className = 'file-preview-content';
    const status = document.createElement('p'); status.setAttribute('role', 'status');
    dialog.append(title, details, toolbar, status, stage); document.body.append(dialog);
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
    const smaller = button('−', () => { scale = Math.max(.25, scale / 1.25); render(); }, 'Уменьшить');
    const larger = button('+', () => { scale = Math.min(4, scale * 1.25); render(); }, 'Увеличить');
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
      clearTimeout(resizeTimer); clearTimeout(deadline); worker?.terminate();
      task?.destroy()?.catch(() => {}); dialog.remove();
      if (currentClose === close) currentClose = null;
    };
    const close = () => { if (dialog.open) dialog.close(); cleanup(); };
    currentClose = close;
    dialog._requestClose = close;
    dialog.addEventListener('close', cleanup, {once:true});
    window.SmartTechDialog?.ensureCloseButton(dialog);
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
        if (!(viewport.width * viewport.height <= 16000000 && Math.max(viewport.width, viewport.height) <= 16384)) throw new RangeError();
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

    function office(blob, format) {
      previous.disabled = next.disabled = true;
      const select = document.createElement('select');
      select.setAttribute('aria-label', tr('Лист'));
      select.setAttribute('data-no-translate', '');
      const fail = () => {
        clearTimeout(deadline);
        worker?.terminate();
        select.remove();
        previous.disabled = next.disabled = true;
        if (!closed) renderUnsupported(tr('Файл повреждён, защищён или превышает лимиты просмотра.'));
      };
      const request = (data, transfer = []) => {
        clearTimeout(deadline);
        deadline = setTimeout(fail, 8000);
        previous.disabled = next.disabled = select.disabled = true;
        worker.postMessage(data, transfer);
      };
      worker = new Worker('/office-preview-worker.js');
      worker.onerror = event => { event.preventDefault(); fail(); };
      worker.onmessage = ({ data }) => {
        clearTimeout(deadline);
        if (closed) return;
        if (data.error) return fail();
        if (data.xml) {
          worker.terminate();
          const pre = document.createElement('pre');
          pre.setAttribute('data-no-translate', '');
          try { pre.textContent = wordText(data.xml); } catch { return fail(); }
          stage.replaceChildren(pre);
          status.textContent = tr('Показан только текст документа.');
          return;
        }
        const { names, index, rows, start, count, width, limited, pageSize } = data;
        if (!select.options.length) {
          names.forEach((name, i) => select.add(new Option(name, i)));
          toolbar.prepend(select);
          smaller.hidden = larger.hidden = true;
          select.onchange = () => request({index: select.selectedIndex, start: 0});
        }
        select.disabled = false;
        previous.disabled = !start;
        next.disabled = start + rows.length >= count;
        previous.onclick = () => request({index, start: start - pageSize});
        next.onclick = () => request({index, start: start + pageSize});
        label.textContent = (start + 1) + '–' + (start + rows.length) + ' / ' + count;
        const table = document.createElement('table');
        table.className = 'preview-grid';
        table.setAttribute('data-no-translate', '');
        const header = table.createTHead().insertRow();
        const heading = (row, text, scope) => {
          const th = document.createElement('th');
          th.scope = scope;
          th.textContent = text;
          row.append(th);
        };
        heading(header, '#', 'col');
        for (let c = 0; c < width; c++) {
          const prefix = c < 26 ? '' : String.fromCharCode(64 + Math.floor(c / 26));
          heading(header, prefix + String.fromCharCode(65 + c % 26), 'col');
        }
        const body = table.createTBody();
        rows.forEach((values, i) => {
          const row = body.insertRow();
          heading(row, start + i + 1, 'row');
          values.forEach(value => { row.insertCell().textContent = value; });
        });
        stage.replaceChildren(table);
        stage.scrollTo(0, 0);
        status.textContent = limited ? tr('Показана только часть таблицы.') : '';
      };
      return blob.arrayBuffer().then(buffer => {
        if (!closed) request({kind: format, buffer}, [buffer]);
      });
    }

    try {
      let blob = file;
      if ((blob?.size || item.sizeBytes) > MAX_BYTES) throw new RangeError();
      if (!blob && name && !kind(mimeType, name) && mimeType && mimeType !== 'application/octet-stream') return renderUnsupported();
      if (!blob) {
        deadline = setTimeout(() => controller.abort(), 30000);
        const response = await fetch(safeUrl(url), {credentials:'same-origin',redirect:'error',cache:'no-store',signal:controller.signal});
        if (response.status === 413) throw new RangeError();
        if ([403,404].includes(response.status)) {
          clearTimeout(deadline);
          return renderUnsupported(tr('Нет доступа к файлу или файл удалён.'));
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = await boundedBlob(response);
        clearTimeout(deadline);
      }
      if (closed) return;
      describe(blob.size, blob.type || mimeType);
      const format = kind(mimeType, name) || kind(blob.type, name);
      if (['xlsx','xls','csv','docx'].includes(format)) {
        await office(blob, format);
        return;
      }
      if (format === 'pdf') {
        if (await blob.slice(0,5).text() !== '%PDF-') throw new Error('Invalid PDF');
        const lib = await import('/pdfjs.js');
        if (closed) return;
        lib.GlobalWorkerOptions.workerSrc = '/pdfjs-worker.js';
        task = lib.getDocument({data:new Uint8Array(await blob.arrayBuffer()),maxImageSize:16000000,isEvalSupported:false,disableFontFace:true,isOffscreenCanvasSupported:false,useSystemFonts:true});
        task.onPassword = () => { renderUnsupported(); task.destroy().catch(()=>{}); };
        deadline = setTimeout(() => task.destroy().catch(() => {}), 15000);
        pdf = await task.promise; await render();
        clearTimeout(deadline);
      } else if (format === 'image') {
        if (!await raster(blob).catch(() => false)) return renderUnsupported(tr('Не удалось открыть файл для просмотра.'));
        if (closed) return;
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
      } else if (format === 'text') {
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
        clearTimeout(deadline); controller.abort(); worker?.terminate();
        if (e instanceof RangeError) return renderUnsupported(tr('Файл превышает лимит просмотра (15 МБ).'));
        renderUnsupported(tr('Не удалось открыть файл для просмотра.'));
        reportPreviewIncident(e?.message || 'File preview open failed', 'PREVIEW_OPEN_ERROR');
      }
    }
  }
  window.SmartTechFilePreview = { open, kind, label: () => window.AppI18n?.language === 'ru' ? 'Просмотр' : tr('Предпросмотр файла') };
})();
