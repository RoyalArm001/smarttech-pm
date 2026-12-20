'use strict';
/* Smart Tech — subtle CSP-safe digital Matrix animation on the login backdrop */

(() => {
  const GLYPHS = '01SMARTTECH<>/{}[]#*+=:01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿ';
  const FONT_SIZE = 14;
  const STEP_X = 18;
  const FRAME_MS = 36;

  function initMatrix() {
    const login = document.getElementById('login');
    const canvas = document.getElementById('loginMatrix');
    if (!login || !canvas || typeof canvas.getContext !== 'function') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reduceMotion = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : { matches: false };

    let width = 0;
    let height = 0;
    let drops = [];
    let rafId = 0;
    let lastTick = 0;

    function palette() {
      const dark = document.documentElement.dataset.theme === 'dark';
      return dark
        ? {
            fade: 'rgba(11, 16, 28, 0.14)',
            lead: 'rgba(191, 219, 254, 0.92)',
            blue: 'rgba(59, 130, 246, 0.68)',
            cyber: 'rgba(16, 185, 129, 0.44)',
          }
        : {
            fade: 'rgba(238, 243, 249, 0.20)',
            lead: 'rgba(29, 78, 216, 0.68)',
            blue: 'rgba(37, 99, 235, 0.34)',
            cyber: 'rgba(13, 148, 136, 0.24)',
          };
    }

    function resize() {
      const rect = login.getBoundingClientRect();
      width = Math.max(320, Math.floor(rect.width || window.innerWidth || 1280));
      height = Math.max(320, Math.floor(rect.height || window.innerHeight || 720));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const cols = Math.max(12, Math.ceil(width / STEP_X));
      const rows = Math.max(12, Math.ceil(height / FONT_SIZE));
      const next = new Array(cols);
      for (let i = 0; i < cols; i++) {
        next[i] = i < drops.length ? drops[i] : Math.floor(Math.random() * -rows);
      }
      drops = next;
      if (reduceMotion.matches) renderStatic();
    }

    function drawFrame() {
      const pal = palette();
      ctx.fillStyle = pal.fade;
      ctx.fillRect(0, 0, width, height);
      ctx.font = `600 ${FONT_SIZE}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

      const cols = drops.length;
      for (let i = 0; i < cols; i++) {
        const y = drops[i] * FONT_SIZE;
        if (y >= 0 && y <= height + FONT_SIZE) {
          const ch = GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
          const x = i * STEP_X;
          const isLead = Math.random() > 0.72;
          ctx.fillStyle = isLead ? pal.lead : (i % 4 === 0 ? pal.cyber : pal.blue);
          ctx.fillText(ch, x, y);
        }
        if (y > height && Math.random() > 0.972) {
          drops[i] = Math.floor(Math.random() * -12);
        } else {
          drops[i] += 1;
        }
      }
    }

    function renderStatic() {
      ctx.clearRect(0, 0, width, height);
      const pal = palette();
      ctx.font = `600 ${FONT_SIZE}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      const rows = Math.max(8, Math.floor(height / FONT_SIZE));
      for (let i = 0; i < drops.length; i++) {
        const base = (i * 5) % rows;
        for (let k = 0; k < 4; k++) {
          const r = (base + k) % rows;
          const ch = GLYPHS[(i + k * 3) % GLYPHS.length];
          ctx.fillStyle = k === 3 ? pal.lead : pal.blue;
          ctx.fillText(ch, i * STEP_X, r * FONT_SIZE);
        }
      }
    }

    function loop(ts) {
      rafId = 0;
      if (login.hidden || document.hidden || reduceMotion.matches) return;
      if (!lastTick || ts - lastTick >= FRAME_MS) {
        lastTick = ts;
        drawFrame();
      }
      rafId = window.requestAnimationFrame(loop);
    }

    function syncState() {
      const shouldRun = !login.hidden && !document.hidden && !reduceMotion.matches;
      if (shouldRun) {
        if (!width || !height) resize();
        if (!rafId) rafId = window.requestAnimationFrame(loop);
      } else {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (reduceMotion.matches && !login.hidden) renderStatic();
      }
    }

    resize();
    syncState();

    window.addEventListener('resize', () => {
      if (!login.hidden) resize();
    });
    document.addEventListener('visibilitychange', syncState);
    new MutationObserver(syncState).observe(login, { attributes: true, attributeFilter: ['hidden'] });
    new MutationObserver(() => {
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);
      if (reduceMotion.matches && !login.hidden) renderStatic();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMatrix);
  } else {
    initMatrix();
  }
})();
