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
    const tabBar = document.createElement('div'); tabBar.className = 'xlsx-sheet-tabs'; tabBar.hidden = true;
    const status = document.createElement('p'); status.setAttribute('role', 'status'); status.className = 'file-preview-status';
    dialog.append(title, details, toolbar, status, stage, tabBar); document.body.append(dialog);
    const controller = new AbortController();
    let closed = false, task, pdf, page = 1, scale = 1, rendering = null, revision = 0;
    let richSheetState = null; // { scaler, canvasEl, naturalW, naturalH, mode: 'fit-width'|'fit-window'|'manual', zoom }
    const button = (label, fn, description = label) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm';
      b.textContent = tr(label); b.setAttribute('aria-label', tr(description)); b.title = tr(description); b.onclick = fn; toolbar.append(b); return b;
    };
    const label = document.createElement('span'); label.className = 'file-preview-page-lbl';
    const previous = button('←', () => { if (page > 1) { page--; render(); } }, 'Предыдущая страница');
    toolbar.append(label);
    const next = button('→', () => { if (pdf && page < pdf.numPages) { page++; render(); } }, 'Следующая страница');
    const zoomSep = document.createElement('span'); zoomSep.className = 'file-preview-sep'; toolbar.append(zoomSep);
    const smaller = button('−', () => {
      if (richSheetState) setSheetZoom(Math.max(0.25, richSheetState.zoom / 1.2), 'manual');
      else { scale = Math.max(.25, scale / 1.25); render(); }
    }, 'Уменьшить');
    const zoomSelect = document.createElement('select');
    zoomSelect.className = 'file-preview-zoom-sel';
    zoomSelect.setAttribute('aria-label', tr('Масштаб'));
    zoomSelect.title = tr('Масштаб');
    zoomSelect.hidden = true;
    [25, 50, 75, 90, 100, 125, 150, 200].forEach(pct => zoomSelect.add(new Option(`${pct}%`, String(pct))));
    toolbar.append(zoomSelect);
    const larger = button('+', () => {
      if (richSheetState) setSheetZoom(Math.min(3, richSheetState.zoom * 1.2), 'manual');
      else { scale = Math.min(4, scale * 1.25); render(); }
    }, 'Увеличить');
    const fitWidthBtn = button('По ширине', () => applySheetFit('fit-width'), 'По ширине');
    const fitWindowBtn = button('По размеру окна', () => applySheetFit('fit-window'), 'По размеру окна');
    const resetZoomBtn = button('100%', () => setSheetZoom(1, 'manual'), 'Сбросить масштаб');
    fitWidthBtn.hidden = fitWindowBtn.hidden = resetZoomBtn.hidden = true;
    button('⛶', async () => {
      // CSS expansion is also available on devices without the Fullscreen API.
      dialog.classList.toggle('file-preview-expanded');
      try { if (document.fullscreenElement) await document.exitFullscreen(); else await dialog.requestFullscreen?.(); } catch { /* expanded dialog remains usable */ }
      setTimeout(() => { if (!closed && richSheetState && richSheetState.mode !== 'manual') applySheetFit(richSheetState.mode); else if (!closed && (pdf || image)) render(); }, 60);
    }, 'Полноэкранный просмотр');
    if (download) button('Скачать', () => { if (typeof download === 'function') download(); else { const a=document.createElement('a'); a.href=safeUrl(download); a.download=''; a.click(); } });
    if (!window.SmartTechDialog) button('Закрыть', () => dialog.close());

    const syncZoomSelect = pct => {
      const val = String(Math.round(pct));
      let opt = [...zoomSelect.options].find(o => o.value === val);
      let custom = zoomSelect.querySelector('[data-custom-zoom]');
      if (opt && !opt.dataset.customZoom) {
        if (custom) custom.remove();
        zoomSelect.value = val;
      } else {
        if (!custom) {
          custom = new Option(`${val}%`, val);
          custom.dataset.customZoom = '1';
          zoomSelect.add(custom, 0);
        } else {
          custom.value = val;
          custom.textContent = `${val}%`;
        }
        zoomSelect.value = val;
      }
    };

    const setSheetZoom = (z, mode = 'manual') => {
      if (!richSheetState) return;
      const clamped = Math.max(0.25, Math.min(3, Number(z) || 1));
      richSheetState.zoom = clamped;
      richSheetState.mode = mode;
      richSheetState.canvasEl.style.transform = clamped === 1 ? '' : `scale(${clamped})`;
      richSheetState.canvasEl.style.transformOrigin = 'top left';
      richSheetState.scaler.style.width = `${Math.ceil(richSheetState.naturalW * clamped)}px`;
      richSheetState.scaler.style.height = `${Math.ceil(richSheetState.naturalH * clamped)}px`;
      syncZoomSelect(clamped * 100);
      fitWidthBtn.setAttribute('aria-pressed', String(mode === 'fit-width'));
      fitWindowBtn.setAttribute('aria-pressed', String(mode === 'fit-window'));
      resetZoomBtn.setAttribute('aria-pressed', String(mode === 'manual' && Math.abs(clamped - 1) < 0.01));
    };

    const applySheetFit = mode => {
      if (!richSheetState) return;
      const availW = Math.max(200, (stage.clientWidth || 320) - 24);
      const availH = Math.max(160, (stage.clientHeight || 320) - 24);
      const wScale = availW / Math.max(1, richSheetState.naturalW);
      const hScale = availH / Math.max(1, richSheetState.naturalH);
      const raw = mode === 'fit-window' ? Math.min(wScale, hScale, 1) : Math.min(wScale, 1);
      setSheetZoom(Math.max(0.3, raw), mode);
    };

    zoomSelect.onchange = () => {
      if (!richSheetState) return;
      const pct = Number(zoomSelect.value);
      if (Number.isFinite(pct) && pct >= 25 && pct <= 300) setSheetZoom(pct / 100, 'manual');
    };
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
      resizeTimer = setTimeout(() => {
        if (closed) return;
        if (richSheetState && richSheetState.mode !== 'manual') applySheetFit(richSheetState.mode);
        else if (pdf || image) render();
      }, 80);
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

    function colIndexToLetters(idx) {
      let n = idx + 1, out = '';
      while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
      }
      return out;
    }

    function applyCellStyle(td, st, cell, showGridLines) {
      if (st?.bg) td.style.backgroundColor = st.bg;
      if (st?.fn) td.style.fontFamily = st.fn;
      if (st?.fs) td.style.fontSize = `${st.fs}pt`;
      if (st?.b) td.style.fontWeight = '700';
      if (st?.i) td.style.fontStyle = 'italic';
      if (st?.u || st?.st) td.style.textDecoration = [st.u ? 'underline' : '', st.st ? 'line-through' : ''].filter(Boolean).join(' ');
      if (st?.fc) td.style.color = st.fc;
      if (st?.va === 'center') td.style.verticalAlign = 'middle';
      else if (st?.va === 'top') td.style.verticalAlign = 'top';
      else if (st?.va === 'bottom') td.style.verticalAlign = 'bottom';
      if (st?.ha) {
        const haMap = { left: 'left', center: 'center', centerContinuous: 'center', right: 'right', justify: 'justify', distributed: 'center', fill: 'left' };
        if (haMap[st.ha]) td.style.textAlign = haMap[st.ha];
      } else if (cell.num) {
        td.style.textAlign = 'right';
      }
      if (st?.ind) td.style.paddingLeft = `${5 + st.ind * 8}px`;
      if (st?.wr || String(cell.t || '').includes('\n')) {
        td.style.whiteSpace = 'pre-wrap';
        td.style.overflowWrap = 'break-word';
      } else {
        td.style.whiteSpace = 'nowrap';
      }
      if (st?.rot === 90 || st?.rot === 255) {
        td.style.writingMode = 'vertical-rl';
        td.style.textAlign = 'center';
      }
      const gridDef = showGridLines ? '1px solid #e2e8f0' : '0 none transparent';
      td.style.borderLeft = st?.bl || gridDef;
      td.style.borderRight = st?.br || gridDef;
      td.style.borderTop = st?.bt || gridDef;
      td.style.borderBottom = st?.bb || gridDef;
    }

    function renderRichWorkbook(data, onSwitchSheet) {
      const { names, tabColors, index, rows, start, count, width, colWidths, colHidden, styles, drawings, showGridLines, limited, legacyXls } = data;
      const visibleCols = [];
      const colOrigToVis = new Map();
      for (let c = 0; c < width; c++) {
        if (colHidden?.[c]) continue;
        colOrigToVis.set(c, visibleCols.length);
        visibleCols.push({ orig: c, w: Math.max(14, Number(colWidths?.[c] || 64)) });
      }
      const rowNumW = count >= 1000 ? 48 : (count >= 100 ? 40 : 34);
      const headerH = 22;

      const wrapper = document.createElement('div');
      wrapper.className = 'xlsx-viewport';
      const scaler = document.createElement('div');
      scaler.className = 'xlsx-scaler';
      const canvasEl = document.createElement('div');
      canvasEl.className = 'xlsx-sheet-canvas' + (showGridLines ? '' : ' is-no-gridlines');

      const table = document.createElement('table');
      table.className = 'preview-grid xlsx-rich-grid';
      table.setAttribute('data-no-translate', '');

      const colgroup = document.createElement('colgroup');
      const cgRow = document.createElement('col');
      cgRow.style.width = `${rowNumW}px`;
      colgroup.append(cgRow);
      for (const vc of visibleCols) {
        const col = document.createElement('col');
        col.style.width = `${vc.w}px`;
        colgroup.append(col);
      }
      table.append(colgroup);

      const thead = table.createTHead();
      const hRow = thead.insertRow();
      hRow.style.height = `${headerH}px`;
      const corner = document.createElement('th');
      corner.scope = 'col';
      corner.textContent = '#';
      hRow.append(corner);
      for (const vc of visibleCols) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = colIndexToLetters(vc.orig);
        hRow.append(th);
      }

      const tbody = table.createTBody();
      const rowDomByOrig = new Map();
      for (const rObj of rows) {
        if (rObj.hid) continue;
        const trEl = tbody.insertRow();
        trEl.style.height = `${Math.max(14, Number(rObj.h || 20))}px`;
        const rh = document.createElement('th');
        rh.scope = 'row';
        rh.textContent = String(rObj.r + 1);
        trEl.append(rh);
        rowDomByOrig.set(rObj.r, trEl);
        for (const cell of rObj.cells) {
          const td = trEl.insertCell();
          if (cell.cs > 1) td.colSpan = cell.cs;
          if (cell.rs > 1) td.rowSpan = cell.rs;
          const st = cell.s !== undefined ? styles[cell.s] : null;
          applyCellStyle(td, st, cell, showGridLines);
          if (cell.runs && cell.runs.length) {
            for (const run of cell.runs) {
              const span = document.createElement('span');
              if (run.b) span.style.fontWeight = '700';
              if (run.i) span.style.fontStyle = 'italic';
              if (run.u || run.strike) span.style.textDecoration = [run.u ? 'underline' : '', run.strike ? 'line-through' : ''].filter(Boolean).join(' ');
              if (run.color) span.style.color = run.color;
              if (run.sz) span.style.fontSize = `${run.sz}pt`;
              if (run.font) span.style.fontFamily = run.font;
              span.textContent = run.t;
              td.append(span);
            }
          } else {
            td.textContent = cell.t;
          }
        }
      }

      canvasEl.append(table);
      const drawingsLayer = document.createElement('div');
      drawingsLayer.className = 'xlsx-drawings-layer';
      drawingsLayer.setAttribute('aria-hidden', 'true');
      canvasEl.append(drawingsLayer);

      scaler.append(canvasEl);
      wrapper.append(scaler);
      stage.replaceChildren(wrapper);
      stage.scrollTo(0, 0);

      // Measure actual DOM dimensions for pixel-accurate drawings & zoom scaling
      const naturalW = Math.max(table.offsetWidth, rowNumW + visibleCols.reduce((a, b) => a + b.w, 0));
      const naturalH = Math.max(table.offsetHeight, headerH + rows.reduce((a, r) => a + (r.hid ? 0 : Math.max(14, Number(r.h || 20))), 0));
      canvasEl.style.width = `${naturalW}px`;
      canvasEl.style.height = `${naturalH}px`;

      // Position safe embedded raster images/logos over the cells using measured DOM offsets (0px drift under border-collapse)
      if (Array.isArray(drawings) && drawings.length) {
        const colCumX = [];
        let lastX = hRow.cells[1]?.offsetLeft ?? rowNumW;
        let visIdx = 0;
        for (let c = 0; c < width; c++) {
          if (colHidden?.[c]) {
            colCumX[c] = lastX;
          } else {
            const thEl = hRow.cells[visIdx + 1];
            colCumX[c] = thEl ? thEl.offsetLeft : lastX;
            lastX = thEl ? (thEl.offsetLeft + thEl.offsetWidth) : (lastX + Math.max(14, Number(colWidths?.[c] || 64)));
            visIdx++;
          }
        }
        colCumX[width] = lastX;

        const rowPosY = r => {
          const domRow = rowDomByOrig.get(r);
          if (domRow) return domRow.offsetTop;
          // Extrapolate smoothly if anchor lies slightly outside visible slice
          let y = headerH;
          for (const rr of rows) {
            if (rr.r >= r) break;
            if (!rr.hid) y += rowDomByOrig.get(rr.r)?.offsetHeight || rr.h;
          }
          return y;
        };

        const resolveColX = (c, offPx) => {
          const idx = Math.max(0, Math.min(width, c));
          return (colCumX[idx] ?? lastX) + Number(offPx || 0);
        };

        drawingsLayer.style.width = `${naturalW}px`;
        drawingsLayer.style.height = `${naturalH}px`;
        for (const dr of drawings) {
          if (!dr?.src || !/^data:image\/(png|jpeg|webp|gif|bmp);base64,/i.test(dr.src)) continue;
          let x = 0, y = 0, w = 0, h = 0;
          if (dr.type === 'two') {
            x = resolveColX(dr.from.col, dr.from.colOffPx);
            y = rowPosY(dr.from.row) + Number(dr.from.rowOffPx || 0);
            const x2 = resolveColX(dr.to.col, dr.to.colOffPx);
            const y2 = rowPosY(dr.to.row) + Number(dr.to.rowOffPx || 0);
            w = Math.max(8, x2 - x);
            h = Math.max(8, y2 - y);
          } else if (dr.type === 'one') {
            x = resolveColX(dr.from.col, dr.from.colOffPx);
            y = rowPosY(dr.from.row) + Number(dr.from.rowOffPx || 0);
            w = Math.max(8, Number(dr.w || 64));
            h = Math.max(8, Number(dr.h || 64));
          } else if (dr.type === 'abs') {
            x = rowNumW + Number(dr.x || 0);
            y = headerH + Number(dr.y || 0);
            w = Math.max(8, Number(dr.w || 64));
            h = Math.max(8, Number(dr.h || 64));
          }
          if (w <= 0 || h <= 0) continue;
          const img = document.createElement('img');
          img.className = 'xlsx-drawing-img';
          img.src = dr.src;
          img.alt = dr.alt || '';
          img.style.left = `${x}px`;
          img.style.top = `${y}px`;
          img.style.width = `${w}px`;
          img.style.height = `${h}px`;
          img.style.objectFit = dr.type === 'two' ? 'fill' : 'contain';
          drawingsLayer.append(img);
        }
      }

      // Render Excel-style bottom worksheet tabs synced with toolbar <select>
      tabBar.replaceChildren();
      if (names.length >= 1) {
        names.forEach((sName, i) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'xlsx-sheet-tab' + (i === index ? ' is-active' : '');
          btn.setAttribute('data-no-translate', '');
          btn.setAttribute('aria-pressed', String(i === index));
          const tc = tabColors?.[i];
          if (tc) btn.style.borderBottomColor = tc;
          btn.textContent = sName;
          btn.onclick = () => { if (i !== index) onSwitchSheet(i); };
          tabBar.append(btn);
        });
        tabBar.hidden = false;
      }

      // Expose zoom controls & automatically pick crisp initial Fit-to-Width scale
      smaller.hidden = larger.hidden = zoomSelect.hidden = fitWidthBtn.hidden = fitWindowBtn.hidden = resetZoomBtn.hidden = false;
      richSheetState = { scaler, canvasEl, naturalW, naturalH, mode: 'fit-width', zoom: 1 };
      applySheetFit('fit-width');

      const notices = [];
      if (limited) notices.push(tr('Показана только часть таблицы.'));
      if (legacyXls) notices.push(tr('Устаревший формат XLS: часть оформления и изображений может отличаться от Excel.'));
      status.textContent = notices.join(' · ');
    }

    function office(blob, format) {
      previous.disabled = next.disabled = true;
      const select = document.createElement('select');
      select.setAttribute('aria-label', tr('Лист'));
      select.setAttribute('data-no-translate', '');
      const fail = () => {
        clearTimeout(deadline);
        worker?.terminate();
        select.remove();
        tabBar.hidden = true;
        richSheetState = null;
        previous.disabled = next.disabled = true;
        if (!closed) renderUnsupported(tr('Файл повреждён, защищён или превышает лимиты просмотра.'));
      };
      const request = (data, transfer = []) => {
        clearTimeout(deadline);
        deadline = setTimeout(fail, 10000);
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
          names.forEach((sName, i) => select.add(new Option(sName, i)));
          toolbar.prepend(select);
          select.onchange = () => request({ index: select.selectedIndex, start: 0 });
        } else {
          select.selectedIndex = index;
        }
        select.disabled = false;
        previous.disabled = !start;
        next.disabled = start + rows.length >= count;
        previous.onclick = () => request({ index, start: Math.max(0, start - pageSize) });
        next.onclick = () => request({ index, start: start + pageSize });
        label.textContent = (start + 1) + '–' + (start + rows.length) + ' / ' + count;

        if (data.rich) {
          renderRichWorkbook(data, i => request({ index: i, start: 0 }));
          return;
        }

        // Plain CSV path: preserve exact natural scrollable grid without forced shrink.
        richSheetState = null;
        smaller.hidden = larger.hidden = zoomSelect.hidden = fitWidthBtn.hidden = fitWindowBtn.hidden = resetZoomBtn.hidden = true;
        tabBar.hidden = true;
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
          heading(header, colIndexToLetters(c), 'col');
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
        if (!closed) request({ kind: format, buffer }, [buffer]);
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
