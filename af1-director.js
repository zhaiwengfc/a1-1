/* ============================================================================
 * AF1 全站通用宣传录制模式 (af1-director.js)
 * ----------------------------------------------------------------------------
 * 触发方式（对普通访客 100% 隐形，不污染对外页面 UI）：
 *   1. URL 参数：?director=1
 *   2. 桌面快捷键：Shift + D 开启/退出；H 隐藏/显示导演控制条
 * 核心能力：
 *   - 一键隐藏无关 UI + 按需保留核心交互（全站三板块通用）
 *   - 9:16 竖屏录制舞台 + 1080×1920 WebGL 高清渲染缓冲（P0）
 *   - 冻结时间自由运镜（0X）、电影慢动作（0.25X/0.5X）、自动平滑环绕
 *   - 镜头记忆与复位（3 组持久化机位 A/B/C，支持游戏与车库/对比器，P1）
 *   - 录制状态隔离（进入后自动冻结存档写入并在退出时还原耐久/金币/战绩，P1）
 *   - 内置 1080×1920 WebGL PNG 截图与 WebM 直录工具
 * ============================================================================ */
(function (global) {
  'use strict';

  const PRESET_KEY = 'af1_director_presets_v1';
  const state = {
    active: false,
    barHidden: false,
    portrait916: true,
    hd1080: true,
    cleanUI: true,
    keepInteractive: true,
    isolated: true,
    timeScale: 1,       // 0 (freeze), 0.25, 0.5, 1, 2
    orbitSpeed: 0,      // 0, 0.22 (slow), 0.52 (mid)
    focusTarget: 'player', // 'player' | 'pit' | 'race'
    recording: false,
    recorder: null,
    recChunks: []
  };

  let styleEl = null;
  let dockEl = null;
  let hintToastEl = null;
  let hintTimer = null;

  function loadPresets() {
    try {
      const raw = localStorage.getItem(PRESET_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function savePresets(map) {
    try {
      localStorage.setItem(PRESET_KEY, JSON.stringify(map));
    } catch (e) {}
  }

  function showHint(msg) {
    if (!hintToastEl) {
      hintToastEl = document.createElement('div');
      hintToastEl.id = 'af1DirectorHint';
      document.body.appendChild(hintToastEl);
    }
    hintToastEl.textContent = msg;
    hintToastEl.classList.add('show');
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      if (hintToastEl) hintToastEl.classList.remove('show');
    }, 2400);
  }

  function injectStyles() {
    if (styleEl) return;
    styleEl = document.createElement('style');
    styleEl.id = 'af1DirectorStyles';
    styleEl.textContent = `
      /* 9:16 竖屏高清录制舞台（居中锁定，外围暗色遮罩便于录屏框选） */
      html.af1-dir-portrait,
      body.af1-dir-portrait {
        background: #0F172A !important;
        overflow-x: hidden !important;
      }
      body.af1-dir-portrait {
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
        justify-content: flex-start !important;
        min-height: 100vh !important;
        padding: 10px 0 74px 0 !important;
        box-sizing: border-box !important;
      }
      body.af1-dir-portrait > header,
      body.af1-dir-portrait > main,
      body.af1-dir-portrait > footer,
      body.af1-dir-portrait #af1GameHost {
        width: min(calc((100vh - 86px) * 9 / 16), 540px) !important;
        max-width: 96vw !important;
        margin-left: auto !important;
        margin-right: auto !important;
        background: #FFFFFF;
        box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
      }
      body.af1-dir-portrait.af1-dir-clean > main {
        padding-top: 8px !important;
        margin-top: 0 !important;
      }
      body.af1-dir-portrait #viewAf1Game,
      body.af1-dir-portrait #af1GameCanvasWrap {
        height: min(calc(100vh - 88px), 960px) !important;
        min-height: 520px !important;
        width: 100% !important;
        border-radius: 16px !important;
      }
      body.af1-dir-portrait.af1-dir-clean #af1GameCenterCol {
        grid-column: 1 / -1 !important;
        padding: 4px !important;
        border: none !important;
        box-shadow: none !important;
      }

      /* 一键隐藏无关 UI（顶部总导航、页脚、悬浮联系/反馈按钮、底部阅读/观看浮条） */
      body.af1-dir-clean #mainSiteHeader,
      body.af1-dir-clean #siteFooter,
      body.af1-dir-clean #newsReadingDock,
      body.af1-dir-clean #tvWatchlistDock,
      body.af1-dir-clean [onclick*="openPortalContactModal"],
      body.af1-dir-clean [onclick*="openFeedbackModal"] {
        display: none !important;
      }
      body.af1-dir-clean {
        padding-top: 10px !important;
      }

      /* 比赛画面内隐藏无关 HUD 侧栏；当关闭「保留交互」时连交互条与画布角标一起隐藏 */
      body.af1-dir-clean #af1GameLeftAside,
      body.af1-dir-clean #af1GameRightCol {
        display: none !important;
      }
      body.af1-dir-clean.af1-dir-no-interact #af1GameCenterLobbyBar,
      body.af1-dir-clean.af1-dir-no-interact #af1GameCanvasLapPill,
      body.af1-dir-clean.af1-dir-no-interact #af1GameWeatherIconBox,
      body.af1-dir-clean.af1-dir-no-interact #af1GameLightsBox,
      body.af1-dir-clean.af1-dir-no-interact #af1GameTagLayer,
      body.af1-dir-clean.af1-dir-no-interact .ax07-v-tools,
      body.af1-dir-clean.af1-dir-no-interact .ax07-v-modebar {
        display: none !important;
      }

      /* 底部极简导演控制条（按 H 彻底隐藏） */
      #af1DirectorDock {
        position: fixed;
        left: 50%;
        bottom: 10px;
        transform: translateX(-50%);
        z-index: 99999;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 6px;
        max-width: 96vw;
        padding: 7px 10px;
        border-radius: 14px;
        background: rgba(15, 23, 42, 0.92);
        backdrop-filter: blur(10px);
        border: 1px solid rgba(148, 163, 184, 0.28);
        color: #F8FAFC;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
        font-size: 11px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
      }
      #af1DirectorDock.hidden-bar {
        display: none !important;
      }
      .af1-dir-grp {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding-right: 6px;
        border-right: 1px solid rgba(148, 163, 184, 0.22);
      }
      .af1-dir-grp:last-child {
        border-right: none;
        padding-right: 0;
      }
      .af1-dir-tag {
        color: #94A3B8;
        font-weight: 600;
        padding: 0 3px;
        white-space: nowrap;
      }
      .af1-dir-btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.32);
        background: rgba(30, 41, 59, 0.85);
        color: #E2E8F0;
        border-radius: 7px;
        padding: 3px 7px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.15s, border-color 0.15s, color 0.15s;
      }
      .af1-dir-btn:hover {
        background: rgba(51, 65, 85, 0.95);
        border-color: #94A3B8;
      }
      .af1-dir-btn.active {
        background: #FACC15;
        border-color: #FACC15;
        color: #0F172A;
      }
      .af1-dir-btn.rec {
        background: #EF4444;
        border-color: #EF4444;
        color: #FFFFFF;
      }
      .af1-dir-pill {
        background: rgba(34, 197, 94, 0.16);
        border: 1px solid rgba(34, 197, 94, 0.45);
        color: #86EFAC;
        border-radius: 999px;
        padding: 2px 7px;
        font-size: 10px;
        font-weight: 700;
        white-space: nowrap;
      }
      #af1DirectorHint {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%) translateY(-8px);
        z-index: 100000;
        background: rgba(15, 23, 42, 0.92);
        color: #F8FAFC;
        border: 1px solid rgba(250, 204, 21, 0.45);
        border-radius: 10px;
        padding: 6px 14px;
        font-size: 12px;
        font-weight: 600;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s, transform 0.2s;
      }
      #af1DirectorHint.show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
    `;
    document.head.appendChild(styleEl);
  }

  function triggerAllResizes() {
    const run = () => {
      try {
        if (global.AF1Game && typeof global.AF1Game.resize === 'function') {
          global.AF1Game.resize();
        }
      } catch (e) {}
      try {
        if (global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
          global.AF1AX07Viewer.getInstances().forEach((v) => {
            if (v && typeof v.setHdMode === 'function') v.setHdMode(state.active && state.hd1080);
            if (v && typeof v.resize === 'function') v.resize();
          });
        }
      } catch (e) {}
      try {
        global.dispatchEvent(new Event('resize'));
      } catch (e) {}
      updateResBadge();
    };
    requestAnimationFrame(() => {
      run();
      setTimeout(run, 140);
    });
  }

  function syncViewerAutoRotate() {
    try {
      if (global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
        global.AF1AX07Viewer.getInstances().forEach((v) => {
          if (v && typeof v.setAutoRotate === 'function') {
            v.setAutoRotate(state.active ? state.orbitSpeed : 0);
          }
        });
      }
    } catch (e) {}
  }

  function applyBodyClasses() {
    const html = document.documentElement;
    const body = document.body;
    html.classList.toggle('af1-dir-portrait', state.active && state.portrait916);
    body.classList.toggle('af1-dir-portrait', state.active && state.portrait916);
    body.classList.toggle('af1-dir-clean', state.active && state.cleanUI);
    body.classList.toggle('af1-dir-no-interact', state.active && state.cleanUI && !state.keepInteractive);
    body.classList.toggle('af1-dir-hd', state.active && state.hd1080);
    syncViewerAutoRotate();
    triggerAllResizes();
  }

  function getActiveCanvas() {
    // 优先取当前可见的 3D 画布（比赛画布 > 车库/首页 AX-07R 画布 > 对比器画布）
    const gameCanvas = global.AF1Game && typeof global.AF1Game.getCanvas === 'function' ? global.AF1Game.getCanvas() : null;
    if (gameCanvas && gameCanvas.offsetParent !== null && gameCanvas.width > 0) return gameCanvas;
    if (global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
      const list = global.AF1AX07Viewer.getInstances();
      for (let i = 0; i < list.length; i++) {
        const c = list[i] && typeof list[i].getCanvas === 'function' ? list[i].getCanvas() : null;
        if (c && c.offsetParent !== null && c.width > 0) return c;
      }
    }
    const anyCanvas = document.querySelector('canvas');
    return anyCanvas || null;
  }

  function updateResBadge() {
    if (!dockEl) return;
    const badge = dockEl.querySelector('[data-dir-res]');
    if (!badge) return;
    const c = getActiveCanvas();
    if (c && c.width && c.height) {
      badge.textContent = `${c.width}×${c.height}`;
    } else {
      badge.textContent = state.hd1080 ? '1080×1920' : '标准';
    }
  }

  function captureCameraPreset(slot) {
    const presets = loadPresets();
    const snap = {
      savedAt: Date.now(),
      focusTarget: state.focusTarget,
      game: (global.AF1Game && typeof global.AF1Game.getDirectorCamera === 'function')
        ? global.AF1Game.getDirectorCamera()
        : null,
      viewers: []
    };
    if (global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
      global.AF1AX07Viewer.getInstances().forEach((v) => {
        if (v && typeof v.getCameraState === 'function') {
          snap.viewers.push(v.getCameraState());
        }
      });
    }
    presets[slot] = snap;
    savePresets(presets);
    showHint(`已保存机位 ${slot}`);
    renderDock();
  }

  function restoreCameraPreset(slot) {
    const presets = loadPresets();
    const snap = presets[slot];
    if (!snap) {
      showHint(`机位 ${slot} 尚未保存，请先点击「存${slot}」`);
      return;
    }
    if (snap.focusTarget) state.focusTarget = snap.focusTarget;
    if (snap.game && global.AF1Game && typeof global.AF1Game.setDirectorCamera === 'function') {
      global.AF1Game.setDirectorCamera(snap.game);
    }
    if (Array.isArray(snap.viewers) && global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
      const list = global.AF1AX07Viewer.getInstances();
      list.forEach((v, idx) => {
        if (snap.viewers[idx] && v && typeof v.setCameraState === 'function') {
          v.setCameraState(snap.viewers[idx]);
        }
      });
    }
    showHint(`已切回机位 ${slot}`);
    renderDock();
  }

  function resetAllCameras() {
    state.focusTarget = 'player';
    state.orbitSpeed = 0;
    if (global.AF1Game && typeof global.AF1Game.resetDirectorCamera === 'function') {
      global.AF1Game.resetDirectorCamera();
    }
    if (global.AF1AX07Viewer && typeof global.AF1AX07Viewer.getInstances === 'function') {
      global.AF1AX07Viewer.getInstances().forEach((v) => {
        if (v && typeof v.resetCamera === 'function') v.resetCamera();
      });
    }
    syncViewerAutoRotate();
    showHint('镜头已复位');
    renderDock();
  }

  function takeSnapshot() {
    const c = getActiveCanvas();
    if (!c) {
      showHint('当前页面没有可导出的 3D 画布');
      return;
    }
    try {
      if (global.AF1Game && typeof global.AF1Game.renderOnce === 'function') {
        global.AF1Game.renderOnce();
      }
      const dataUrl = c.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `AF1-Director-${c.width}x${c.height}-${Date.now()}.png`;
      a.click();
      showHint(`已导出高清截图 (${c.width}×${c.height})`);
    } catch (e) {
      showHint('截图失败：请确认画布已渲染');
    }
  }

  function toggleWebmRecording() {
    if (state.recording && state.recorder) {
      try { state.recorder.stop(); } catch (e) {}
      state.recording = false;
      renderDock();
      return;
    }
    const c = getActiveCanvas();
    if (!c || typeof c.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
      showHint('当前浏览器不支持画布直录，请使用 OBS / 系统录屏');
      return;
    }
    try {
      const stream = c.captureStream(60);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12000000 });
      state.recChunks = [];
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) state.recChunks.push(ev.data);
      };
      rec.onstop = () => {
        const blob = new Blob(state.recChunks, { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `AF1-Director-${c.width}x${c.height}-${Date.now()}.webm`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        showHint(`已导出高清视频 (${c.width}×${c.height} WebM)`);
      };
      rec.start();
      state.recorder = rec;
      state.recording = true;
      showHint(`开始录制 3D 画布 (${c.width}×${c.height} @ 60fps)，再次点击停止`);
      renderDock();
    } catch (e) {
      showHint('画布直录启动失败，请使用系统录屏');
    }
  }

  function renderDock() {
    if (!state.active) {
      if (dockEl) dockEl.remove();
      dockEl = null;
      return;
    }
    if (!dockEl) {
      dockEl = document.createElement('div');
      dockEl.id = 'af1DirectorDock';
      document.body.appendChild(dockEl);
    }
    dockEl.classList.toggle('hidden-bar', state.barHidden);
    const presets = loadPresets();
    const orbitLabel = state.orbitSpeed === 0 ? '环绕:关' : state.orbitSpeed < 0.35 ? '环绕:慢' : '环绕:中';
    const focusLabel = state.focusTarget === 'pit' ? '锁定:维修区' : state.focusTarget === 'race' ? '锁定:第一人称' : '锁定:主机';

    dockEl.innerHTML = `
      <span class="af1-dir-grp">
        <span class="af1-dir-pill">录制隔离中</span>
        <span class="af1-dir-tag" data-dir-res>1080×1920</span>
      </span>
      <span class="af1-dir-grp">
        <button class="af1-dir-btn ${state.portrait916 ? 'active' : ''}" data-act="portrait">9:16 竖屏</button>
        <button class="af1-dir-btn ${state.hd1080 ? 'active' : ''}" data-act="hd">1080P 高清</button>
        <button class="af1-dir-btn ${state.cleanUI ? 'active' : ''}" data-act="clean">隐藏UI</button>
        <button class="af1-dir-btn ${state.keepInteractive ? 'active' : ''}" data-act="interact">保留交互</button>
      </span>
      <span class="af1-dir-grp">
        <span class="af1-dir-tag">速度</span>
        ${[0, 0.25, 0.5, 1, 2].map((s) => `<button class="af1-dir-btn ${state.timeScale === s ? 'active' : ''}" data-speed="${s}">${s === 0 ? '冻结' : s + 'X'}</button>`).join('')}
      </span>
      <span class="af1-dir-grp">
        <button class="af1-dir-btn ${state.orbitSpeed > 0 ? 'active' : ''}" data-act="orbit">${orbitLabel}</button>
        <button class="af1-dir-btn ${state.focusTarget !== 'player' ? 'active' : ''}" data-act="focus">${focusLabel}</button>
        ${['A', 'B', 'C'].map((k) => `
          <button class="af1-dir-btn" data-save="${k}" title="保存当前机位到 ${k}">存${k}</button>
          <button class="af1-dir-btn ${presets[k] ? 'active' : ''}" data-load="${k}" title="切回机位 ${k}">${k}</button>
        `).join('')}
        <button class="af1-dir-btn" data-act="reset">复位</button>
      </span>
      <span class="af1-dir-grp">
        <button class="af1-dir-btn" data-act="snap">截图</button>
        <button class="af1-dir-btn ${state.recording ? 'rec' : ''}" data-act="rec">${state.recording ? '停止录制' : '直录WebM'}</button>
        <button class="af1-dir-btn" data-act="hide" title="按 H 键恢复">隐藏条(H)</button>
        <button class="af1-dir-btn" data-act="exit">退出</button>
      </span>
    `;

    dockEl.onclick = (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      const spd = btn.getAttribute('data-speed');
      const saveK = btn.getAttribute('data-save');
      const loadK = btn.getAttribute('data-load');

      if (spd !== null) {
        state.timeScale = Number(spd);
        showHint(state.timeScale === 0 ? '画面已冻结（仍可 360° 自由拖曳镜头）' : `播放速度已切至 ${state.timeScale}X`);
        renderDock();
        return;
      }
      if (saveK) { captureCameraPreset(saveK); return; }
      if (loadK) { restoreCameraPreset(loadK); return; }
      if (act === 'portrait') { state.portrait916 = !state.portrait916; applyBodyClasses(); renderDock(); return; }
      if (act === 'hd') { state.hd1080 = !state.hd1080; applyBodyClasses(); renderDock(); return; }
      if (act === 'clean') { state.cleanUI = !state.cleanUI; applyBodyClasses(); renderDock(); return; }
      if (act === 'interact') { state.keepInteractive = !state.keepInteractive; applyBodyClasses(); renderDock(); return; }
      if (act === 'orbit') {
        state.orbitSpeed = state.orbitSpeed === 0 ? 0.22 : state.orbitSpeed < 0.35 ? 0.52 : 0;
        syncViewerAutoRotate();
        renderDock();
        return;
      }
      if (act === 'focus') {
        state.focusTarget = state.focusTarget === 'player' ? 'pit' : state.focusTarget === 'pit' ? 'race' : 'player';
        if (global.AF1Game && typeof global.AF1Game.setCameraMode === 'function') {
          global.AF1Game.setCameraMode(state.focusTarget === 'race' ? 'race' : 'manager');
        }
        renderDock();
        return;
      }
      if (act === 'reset') { resetAllCameras(); return; }
      if (act === 'snap') { takeSnapshot(); return; }
      if (act === 'rec') { toggleWebmRecording(); return; }
      if (act === 'hide') { state.barHidden = true; renderDock(); showHint('控制条已隐藏，按 H 键可重新唤出'); return; }
      if (act === 'exit') { disable(); return; }
    };
    updateResBadge();
  }

  function enable() {
    if (state.active) return;
    injectStyles();
    state.active = true;
    state.barHidden = false;
    state.isolated = true;
    try {
      if (global.AF1Game && typeof global.AF1Game.enterDirectorIsolation === 'function') {
        global.AF1Game.enterDirectorIsolation();
      }
    } catch (e) {}
    applyBodyClasses();
    renderDock();
    showHint('已进入 Director Mode（存档已隔离 · 按 H 隐藏控制条 · Shift+D 退出）');
  }

  function disable() {
    if (!state.active) return;
    if (state.recording && state.recorder) {
      try { state.recorder.stop(); } catch (e) {}
      state.recording = false;
    }
    state.active = false;
    state.timeScale = 1;
    state.orbitSpeed = 0;
    state.focusTarget = 'player';
    applyBodyClasses();
    renderDock();
    try {
      if (global.AF1Game && typeof global.AF1Game.exitDirectorIsolation === 'function') {
        global.AF1Game.exitDirectorIsolation();
      }
    } catch (e) {}
    showHint('已退出 Director Mode，用户存档与耐久已完整还原');
  }

  function toggle() {
    if (state.active) disable();
    else enable();
  }

  // 键盘快捷键：Shift + D 开关；H 隐藏/恢复控制条
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || (e.target && e.target.isContentEditable)) return;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'D' || e.key === 'd')) {
      e.preventDefault();
      toggle();
      return;
    }
    if (state.active && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'h' || e.key === 'H')) {
      e.preventDefault();
      state.barHidden = !state.barHidden;
      renderDock();
    }
  });

  // 支持 URL 参数 ?director=1 自动进入
  const bootFromUrl = () => {
    try {
      const qs = new URLSearchParams(global.location.search || '');
      if (qs.get('director') === '1' || qs.get('director') === 'true') {
        setTimeout(enable, 260);
      }
    } catch (e) {}
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootFromUrl);
  } else {
    bootFromUrl();
  }

  global.AF1Director = {
    enable,
    disable,
    toggle,
    isActive: () => state.active,
    isIsolated: () => state.active && state.isolated,
    isHdMode: () => state.active && state.hd1080,
    isPortrait: () => state.active && state.portrait916,
    getTimeScale: () => (state.active ? state.timeScale : null),
    getOrbitSpeed: () => (state.active ? state.orbitSpeed : 0),
    getFocusTarget: () => (state.active ? state.focusTarget : 'player'),
    capturePreset: captureCameraPreset,
    restorePreset: restoreCameraPreset,
    resetCameras: resetAllCameras
  };
})(window);
