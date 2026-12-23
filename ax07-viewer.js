/* ============================================================================
 * AX-07 游隼 · 共享 3D 模块化展台组件 (ax07-viewer.js)
 * ----------------------------------------------------------------------------
 * 1. 基于主站已有 Three.js r128，零外部依赖，直接解析二进制 GLB 零件模型。
 * 2. 双通道加载：http(s) 优先 fetch 二进制 .glb；本地双击 file:// 或 fetch 失败
 *    时自动回退加载 ./game-assets/ax07/models-js/<id>.js，离线/在线均完整可交互。
 * 3. 首页 Hero 展台与游戏大厅中央 3D 视口共用同一套交互控制：
 *    - 右上角：整机 / 拆解 切换按钮
 *    - 底部居中：旋转 / 旋翼 / − / + / 复位（对齐商品详情页 3D 控制栏）
 * 4. 第 6 类固定支架 (ax_frame) 与机身合并为一个装配单元，保留原有 5 大装备栏。
 * ============================================================================ */
(function (global) {
  'use strict';

  const MODEL_BASE = './game-assets/ax07/models/';
  const MODEL_JS_BASE = './game-assets/ax07/models-js/';
  const CARD_BASE = './game-assets/ax07/cards/';
  const SAVE_KEYS = ['af1_game_save_v1', 'af1_game_state_v3', 'af1_game_state_v2'];
  const WIN_NAME_PREFIX = 'AF1_GAME_SAVE_V1:';

  const DEFAULT_EQUIPPED = {
    fuselage: 'f_std',
    rotors: 'r_std',
    battery: 'b_std',
    aero: 'a_std',
    power: 'p_std'
  };

  // 四组旋翼舱中心坐标（与 AX-07-Models/README.md 严格一致）
  const POD_SPECS = [
    { key: 'FL', pos: [-1.22, 0,  1.45], reverse: false, rotY: 0,       explode: [-0.58, 0.22,  0.65] },
    { key: 'FR', pos: [-1.22, 0, -1.45], reverse: true,  rotY: Math.PI, explode: [-0.58, 0.22, -0.65] },
    { key: 'RL', pos: [ 1.22, 0,  1.45], reverse: true,  rotY: 0,       explode: [ 0.58, 0.22,  0.65] },
    { key: 'RR', pos: [ 1.22, 0, -1.45], reverse: false, rotY: Math.PI, explode: [ 0.58, 0.22, -0.65] }
  ];

  const THRUSTER_POS = [2.76, -0.124, 0];

  // 共享二进制 GLB 缓存，避免重复请求
  const bufCache = new Map();
  let stylesInjected = false;

  function injectStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'ax07-viewer-styles';
    style.textContent = `
      .ax07-stage {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        user-select: none;
        -webkit-user-select: none;
        touch-action: pan-y;
      }
      .ax07-stage canvas {
        position: absolute;
        inset: 0;
        display: block;
        width: 100%;
        height: 100%;
        cursor: grab;
        z-index: 2;
      }
      .ax07-stage canvas:active {
        cursor: grabbing;
      }
      .ax07-fallback {
        position: absolute;
        inset: 0;
        z-index: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        pointer-events: none;
        padding: 18px;
      }
      .ax07-fallback img {
        max-width: 88%;
        max-height: 78%;
        object-fit: contain;
      }
      .ax07-mode-toggle {
        position: absolute;
        top: 12px;
        right: 12px;
        z-index: 18;
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 4px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.92);
        border: 1px solid #e2e6eb;
        box-shadow: 0 4px 14px rgba(24, 42, 64, 0.08);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
      }
      .ax07-mode-toggle button {
        height: 28px;
        padding: 0 11px;
        border: 0;
        border-radius: 9999px;
        background: transparent;
        color: #424245;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease, color 0.15s ease;
      }
      .ax07-mode-toggle button:hover {
        color: #1D1D1F;
        background: #F3F4F6;
      }
      .ax07-mode-toggle button.is-on {
        background: #E5E7EB;
        color: #1D1D1F;
      }
      .ax07-tools {
        position: absolute;
        left: 50%;
        bottom: 12px;
        transform: translateX(-50%);
        z-index: 18;
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 4px 5px;
        border-radius: 14px;
        background: rgba(255, 255, 255, 0.94);
        border: 1px solid #e2e6eb;
        box-shadow: 0 4px 16px rgba(24, 42, 64, 0.08);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        max-width: calc(100% - 16px);
      }
      .ax07-tools button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        height: 32px;
        padding: 0 9px;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: #1D1D1F;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
      }
      .ax07-tools button:hover {
        background: #F3F4F6;
      }
      .ax07-tools button:active {
        transform: scale(0.96);
      }
      .ax07-tools button.is-on {
        background: #E5E7EB;
        color: #1D1D1F;
      }
      .ax07-tools button svg {
        width: 15px;
        height: 15px;
        stroke: currentColor;
        stroke-width: 1.9;
        fill: none;
        stroke-linecap: round;
        stroke-linejoin: round;
        flex-shrink: 0;
      }
      .ax07-sep {
        width: 1px;
        height: 18px;
        background: #e0e4e9;
        margin: 0 3px;
        flex-shrink: 0;
      }
      @media (max-width: 480px) {
        .ax07-tools button span {
          display: none;
        }
        .ax07-tools button {
          padding: 0 8px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function extractEquippedFromRaw(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.craftLoadout && parsed.craftLoadout.equipped) {
        return Object.assign({}, DEFAULT_EQUIPPED, parsed.craftLoadout.equipped);
      }
      if (parsed && parsed.equipped) {
        return Object.assign({}, DEFAULT_EQUIPPED, parsed.equipped);
      }
    } catch (_) {}
    return null;
  }

  function readSavedEquipped() {
    // 1. 优先读取 localStorage 主存档与旧版兼容存档
    try {
      if (global.localStorage) {
        for (let i = 0; i < SAVE_KEYS.length; i++) {
          const eq = extractEquippedFromRaw(global.localStorage.getItem(SAVE_KEYS[i]));
          if (eq) return eq;
        }
      }
    } catch (_) {}
    // 2. 兜底读取 window.name 存档（适配部分禁用 localStorage 的本地 file:// 浏览器）
    try {
      if (typeof global.name === 'string' && global.name.indexOf(WIN_NAME_PREFIX) === 0) {
        const eq = extractEquippedFromRaw(global.name.slice(WIN_NAME_PREFIX.length));
        if (eq) return eq;
      }
    } catch (_) {}
    return Object.assign({}, DEFAULT_EQUIPPED);
  }

  function decodeB64ToBuf(b64) {
    const bin = global.atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function loadViaScript(id) {
    return new Promise((resolve, reject) => {
      const store = global.__AF1_AX07_GLB_B64__;
      if (store && typeof store[id] === 'string') {
        try {
          const buf = decodeB64ToBuf(store[id]);
          delete store[id];
          resolve(buf);
          return;
        } catch (err) {
          reject(err);
          return;
        }
      }
      const script = document.createElement('script');
      script.src = `${MODEL_JS_BASE}${encodeURIComponent(id)}.js`;
      script.async = true;
      script.onload = () => {
        script.remove();
        const loaded = global.__AF1_AX07_GLB_B64__ && global.__AF1_AX07_GLB_B64__[id];
        if (typeof loaded !== 'string') {
          reject(new Error(`Missing script payload for ${id}`));
          return;
        }
        try {
          const buf = decodeB64ToBuf(loaded);
          delete global.__AF1_AX07_GLB_B64__[id];
          resolve(buf);
        } catch (err) {
          reject(err);
        }
      };
      script.onerror = () => {
        script.remove();
        reject(new Error(`Failed to load ${MODEL_JS_BASE}${id}.js`));
      };
      (document.head || document.body || document.documentElement).appendChild(script);
    });
  }

  function fetchGlbBuffer(id) {
    if (bufCache.has(id)) return bufCache.get(id);
    const isFileProto = Boolean(global.location && global.location.protocol === 'file:');
    const p = (isFileProto
      ? loadViaScript(id)
      : fetch(`${MODEL_BASE}${encodeURIComponent(id)}.glb`)
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${id}`);
            return res.arrayBuffer();
          })
          .catch(() => loadViaScript(id))
    ).catch((err) => {
      bufCache.delete(id);
      throw err;
    });
    bufCache.set(id, p);
    return p;
  }

  function parseGlbHierarchy(buf, T) {
    const dv = new DataView(buf);
    const jsonLen = dv.getUint32(12, true);
    const jsonText = new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen));
    const g = JSON.parse(jsonText);
    const binOffset = 28 + jsonLen;

    const getTypedArray = (accessorIdx) => {
      const a = g.accessors[accessorIdx];
      const bv = g.bufferViews[a.bufferView];
      const byteOff = binOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
      const compCount = a.type === 'VEC4' ? 4 : a.type === 'VEC3' ? 3 : a.type === 'VEC2' ? 2 : 1;
      const len = a.count * compCount;
      let Ctor = Float32Array;
      if (a.componentType === 5121) Ctor = Uint8Array;
      else if (a.componentType === 5123) Ctor = Uint16Array;
      else if (a.componentType === 5125) Ctor = Uint32Array;
      else if (a.componentType === 5126) Ctor = Float32Array;
      const arr = new Ctor(buf, byteOff, len);
      return { arr, compCount, count: a.count, normalized: Boolean(a.normalized), componentType: a.componentType };
    };

    const readAttribute = (accessorIdx, forceVec3Color) => {
      const { arr, compCount, count, normalized, componentType } = getTypedArray(accessorIdx);
      if (forceVec3Color && compCount === 4) {
        // Three.js r128 MeshStandardMaterial 期望 vec3 color，转成 RGB 浮点避免着色器不兼容
        const out = new Float32Array(count * 3);
        const scale = (normalized && componentType === 5121) ? (1 / 255) : 1;
        for (let i = 0; i < count; i++) {
          out[i * 3]     = arr[i * 4] * scale;
          out[i * 3 + 1] = arr[i * 4 + 1] * scale;
          out[i * 3 + 2] = arr[i * 4 + 2] * scale;
        }
        return new T.BufferAttribute(out, 3);
      }
      if (normalized && componentType === 5121) {
        const out = new Float32Array(arr.length);
        for (let i = 0; i < arr.length; i++) out[i] = arr[i] / 255;
        return new T.BufferAttribute(out, compCount);
      }
      return new T.BufferAttribute(arr.slice ? arr.slice() : arr, compCount);
    };

    const materials = (g.materials || []).map((m) => {
      const p = m.pbrMetallicRoughness || {};
      const bc = p.baseColorFactor || [0.85, 0.85, 0.85, 1];
      const em = m.emissiveFactor || [0, 0, 0];
      const matName = String(m.name || '').toLowerCase();
      const isCanopy = matName.includes('canopy') || matName.includes('glass');
      return new T.MeshStandardMaterial({
        color: new T.Color(bc[0], bc[1], bc[2]),
        metalness: typeof p.metallicFactor === 'number' ? Math.min(0.88, p.metallicFactor) : 0.25,
        roughness: typeof p.roughnessFactor === 'number' ? Math.max(0.14, p.roughnessFactor) : 0.42,
        emissive: new T.Color(em[0], em[1], em[2]),
        emissiveIntensity: (em[0] || em[1] || em[2]) ? 1.1 : 0,
        side: T.DoubleSide,
        transparent: isCanopy || bc[3] < 0.99,
        opacity: isCanopy ? 0.72 : (typeof bc[3] === 'number' ? bc[3] : 1)
      });
    });

    const spinNodes = [];
    const namedNodes = {};

    const buildNode = (nodeIdx) => {
      const nodeDef = g.nodes[nodeIdx];
      const group = new T.Group();
      group.name = nodeDef.name || `node_${nodeIdx}`;
      if (nodeDef.name) namedNodes[nodeDef.name] = group;
      if (Array.isArray(nodeDef.translation)) group.position.fromArray(nodeDef.translation);
      if (Array.isArray(nodeDef.rotation)) group.quaternion.fromArray(nodeDef.rotation);
      if (Array.isArray(nodeDef.scale)) group.scale.fromArray(nodeDef.scale);

      if (nodeDef.extras && Array.isArray(nodeDef.extras.axis)) {
        const ax = nodeDef.extras.axis;
        spinNodes.push({
          node: group,
          axis: new T.Vector3(ax[0], ax[1], ax[2]).normalize()
        });
      }

      if (typeof nodeDef.mesh === 'number') {
        const meshDef = g.meshes[nodeDef.mesh];
        for (const pr of meshDef.primitives) {
          const geo = new T.BufferGeometry();
          if (typeof pr.attributes.POSITION === 'number') {
            geo.setAttribute('position', readAttribute(pr.attributes.POSITION, false));
          }
          if (typeof pr.attributes.NORMAL === 'number') {
            geo.setAttribute('normal', readAttribute(pr.attributes.NORMAL, false));
          }
          const hasColor = typeof pr.attributes.COLOR_0 === 'number';
          if (hasColor) {
            geo.setAttribute('color', readAttribute(pr.attributes.COLOR_0, true));
          }
          if (typeof pr.indices === 'number') {
            geo.setIndex(readAttribute(pr.indices, false));
          }
          const baseMat = (typeof pr.material === 'number' && materials[pr.material])
            ? materials[pr.material]
            : new T.MeshStandardMaterial({ color: 0xCBD5E1, metalness: 0.3, roughness: 0.4 });
          const finalMat = hasColor ? baseMat.clone() : baseMat;
          if (hasColor) finalMat.vertexColors = true;
          const mesh = new T.Mesh(geo, finalMat);
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          group.add(mesh);
        }
      }

      if (Array.isArray(nodeDef.children)) {
        for (const childIdx of nodeDef.children) {
          group.add(buildNode(childIdx));
        }
      }
      return group;
    };

    const root = new T.Group();
    const sceneDef = (g.scenes && g.scenes[g.scene || 0]) || { nodes: [] };
    for (const rIdx of (sceneDef.nodes || [])) {
      root.add(buildNode(rIdx));
    }
    return { root, spinNodes, namedNodes };
  }

  function disposeObject(obj) {
    if (!obj) return;
    obj.traverse((c) => {
      if (c.isMesh) {
        if (c.geometry) c.geometry.dispose();
        if (c.material) {
          if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose());
          else c.material.dispose();
        }
      }
    });
  }

  function mount(containerOrId, options) {
    const T = global.THREE;
    const container = typeof containerOrId === 'string'
      ? document.getElementById(containerOrId)
      : containerOrId;
    if (!container || !T) return null;

    injectStyles();

    const opts = Object.assign({
      autoRotate: false,
      spinRotors: true,
      exploded: false,
      defaultYaw: -0.58,
      defaultPitch: 0.42,
      defaultZoom: 1.0,
      bob: true,
      syncStorage: true
    }, options || {});

    // 确保挂载容器为定位上下文
    const cs = global.getComputedStyle ? global.getComputedStyle(container) : null;
    if (cs && cs.position === 'static') {
      container.style.position = 'relative';
    }

    container.innerHTML = '';
    const stage = document.createElement('div');
    stage.className = 'ax07-stage';

    const fallback = document.createElement('div');
    fallback.className = 'ax07-fallback';
    fallback.innerHTML = `<img src="${CARD_BASE}full.webp" alt="AX-07 游隼 3D 模型预览" />`;

    const modeToggle = document.createElement('div');
    modeToggle.className = 'ax07-mode-toggle';
    modeToggle.setAttribute('role', 'group');
    modeToggle.setAttribute('aria-label', '整机与拆解切换');
    modeToggle.innerHTML = `
      <button type="button" data-ax07-mode="assembled" class="is-on">整机</button>
      <button type="button" data-ax07-mode="exploded">拆解</button>
    `;

    const tools = document.createElement('div');
    tools.className = 'ax07-tools';
    tools.setAttribute('role', 'toolbar');
    tools.setAttribute('aria-label', '3D 模型控制栏');
    tools.innerHTML = `
      <button type="button" data-ax07-btn="spin" aria-pressed="false" title="自动旋转">
        <svg viewBox="0 0 24 24"><path d="M16 14l4-3 3 4M20 11c1 9-18 9-18 1 0-6 12-7 16-4M12 2v20"/></svg>
        <span>旋转</span>
      </button>
      <button type="button" data-ax07-btn="rotor" aria-pressed="false" title="旋翼转动">
        <svg viewBox="0 0 24 24"><path d="M10 11C2 4 11 0 14 4c2 2-1 5-1 6M14 11c9-5 11 6 5 6-3 0-4-3-5-4M12 14c1 10-9 8-8 3 0-3 5-4 6-4M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0"/></svg>
        <span>旋翼</span>
      </button>
      <span class="ax07-sep" aria-hidden="true"></span>
      <button type="button" data-ax07-btn="zoomOut" aria-label="缩小" title="缩小">
        <svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>
      </button>
      <button type="button" data-ax07-btn="zoomIn" aria-label="放大" title="放大">
        <svg viewBox="0 0 24 24"><path d="M4 12h16M12 4v16"/></svg>
      </button>
      <button type="button" data-ax07-btn="reset" aria-label="复位视角" title="复位视角">
        <svg viewBox="0 0 24 24"><path d="M3 4v6h6M3 10a9 9 0 1 1 2 8"/></svg>
      </button>
    `;

    stage.appendChild(fallback);
    stage.appendChild(modeToggle);
    stage.appendChild(tools);
    container.appendChild(stage);

    let renderer = null;
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch (err) {
      console.warn('[AF1AX07Viewer] WebGL 不可用，降级为静态渲染图：', err);
      return null;
    }

    renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, 2));
    renderer.outputEncoding = T.sRGBEncoding;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setClearColor(0x000000, 0);
    stage.insertBefore(renderer.domElement, fallback);

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(36, 1.6, 0.1, 100);

    // 柔和明亮的摄影棚三点布光
    scene.add(new T.HemisphereLight(0xFFFFFF, 0xCBD5E1, 1.25));
    const keyLight = new T.DirectionalLight(0xFFFFFF, 1.35);
    keyLight.position.set(-7, 11, 9);
    scene.add(keyLight);

    const fillLight = new T.DirectionalLight(0xE0F2FE, 0.65);
    fillLight.position.set(8, 4, 6);
    scene.add(fillLight);

    const rimLight = new T.DirectionalLight(0xE2E8F0, 0.72);
    rimLight.position.set(6, 7, -10);
    scene.add(rimLight);

    const underLight = new T.DirectionalLight(0xF8FAFC, 0.42);
    underLight.position.set(0, -6, 2);
    scene.add(underLight);

    const craftRig = new T.Group();
    scene.add(craftRig);

    let yaw = opts.defaultYaw;
    let pitch = opts.defaultPitch;
    let zoom = opts.defaultZoom;
    let autoRotate = Boolean(opts.autoRotate);
    let spinRotors = Boolean(opts.spinRotors);
    let exploded = Boolean(opts.exploded);
    let explodeProgress = exploded ? 1 : 0;
    let active = true;
    let disposed = false;
    let rafId = null;
    let lastTime = performance.now();
    let loadSeq = 0;

    let currentEquipped = Object.assign({}, DEFAULT_EQUIPPED, opts.equipped || readSavedEquipped());
    let slotGroups = {
      fuselage: null,
      canopy: null,
      canopyBasePos: null,
      frame: null,
      battery: null,
      aero: null,
      power: null,
      pods: []
    };
    let spinTargets = [];

    const btnAssembled = modeToggle.querySelector('[data-ax07-mode="assembled"]');
    const btnExploded = modeToggle.querySelector('[data-ax07-mode="exploded"]');
    const btnSpin = tools.querySelector('[data-ax07-btn="spin"]');
    const btnRotor = tools.querySelector('[data-ax07-btn="rotor"]');
    const btnZoomOut = tools.querySelector('[data-ax07-btn="zoomOut"]');
    const btnZoomIn = tools.querySelector('[data-ax07-btn="zoomIn"]');
    const btnReset = tools.querySelector('[data-ax07-btn="reset"]');

    function syncUI() {
      btnAssembled.classList.toggle('is-on', !exploded);
      btnExploded.classList.toggle('is-on', exploded);
      btnSpin.classList.toggle('is-on', autoRotate);
      btnSpin.setAttribute('aria-pressed', String(autoRotate));
      btnRotor.classList.toggle('is-on', spinRotors);
      btnRotor.setAttribute('aria-pressed', String(spinRotors));
    }

    function updateCamera() {
      const dist = (exploded ? 12.2 : 9.4) / zoom;
      const clampedPitch = Math.max(-0.22, Math.min(1.22, pitch));
      const cp = Math.cos(clampedPitch);
      camera.position.set(
        Math.sin(yaw) * cp * dist,
        Math.sin(clampedPitch) * dist + 0.12,
        Math.cos(yaw) * cp * dist
      );
      camera.lookAt(0, 0.05, 0);
    }

    function applyExplodeOffsets(t) {
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      if (slotGroups.canopy && slotGroups.canopyBasePos) {
        slotGroups.canopy.position.set(
          slotGroups.canopyBasePos.x - 0.30 * e,
          slotGroups.canopyBasePos.y + 0.85 * e,
          slotGroups.canopyBasePos.z
        );
      }
      if (slotGroups.frame) {
        slotGroups.frame.position.set(0, -0.82 * e, 0);
      }
      if (slotGroups.battery) {
        slotGroups.battery.position.set(-1.12 * e, -0.45 * e, 0);
      }
      if (slotGroups.aero) {
        slotGroups.aero.position.set(1.02 * e, 0.55 * e, 0);
      }
      if (slotGroups.power) {
        slotGroups.power.position.set(THRUSTER_POS[0] + 0.96 * e, THRUSTER_POS[1], THRUSTER_POS[2]);
      }
      for (const pod of slotGroups.pods) {
        pod.group.position.set(
          pod.basePos[0] + pod.explode[0] * e,
          pod.basePos[1] + pod.explode[1] * e,
          pod.basePos[2] + pod.explode[2] * e
        );
      }
    }

    async function loadAssembly(eq) {
      const seq = ++loadSeq;
      const fuseId = eq.fuselage || 'f_std';
      const rotorId = eq.rotors || 'r_std';
      const batId = eq.battery || 'b_std';
      const aeroId = eq.aero || 'a_std';
      const powerId = eq.power || 'p_std';

      const ids = [
        fuseId,
        'ax_frame',
        batId,
        aeroId,
        powerId,
        'ax_power',
        rotorId,
        `${rotorId}_reverse`
      ];

      try {
        const buffers = await Promise.all(ids.map((id) => fetchGlbBuffer(id)));
        if (disposed || seq !== loadSeq) return;

        const [
          fuseBuf, frameBuf, batBuf, aeroBuf, powerBuf, liftMotorBuf, rotorNormBuf, rotorRevBuf
        ] = buffers;

        while (craftRig.children.length > 0) {
          const old = craftRig.children[0];
          craftRig.remove(old);
          disposeObject(old);
        }
        spinTargets = [];

        const newRoot = new T.Group();
        const fuseParsed = parseGlbHierarchy(fuseBuf, T);
        const frameParsed = parseGlbHierarchy(frameBuf, T);
        const batParsed = parseGlbHierarchy(batBuf, T);
        const aeroParsed = parseGlbHierarchy(aeroBuf, T);
        const powerParsed = parseGlbHierarchy(powerBuf, T);

        // 机身与固定支架 (ax_frame) 合并归属机身装配单元
        newRoot.add(fuseParsed.root);
        newRoot.add(frameParsed.root);
        newRoot.add(batParsed.root);
        newRoot.add(aeroParsed.root);

        powerParsed.root.position.set(THRUSTER_POS[0], THRUSTER_POS[1], THRUSTER_POS[2]);
        newRoot.add(powerParsed.root);
        for (const st of powerParsed.spinNodes) {
          spinTargets.push({ node: st.node, axis: st.axis, speed: 12.0 });
        }

        const pods = [];
        for (const spec of POD_SPECS) {
          const podGroup = new T.Group();
          podGroup.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);

          const rotorParsed = parseGlbHierarchy(spec.reverse ? rotorRevBuf : rotorNormBuf, T);
          if (spec.rotY && rotorParsed.namedNodes.Duct) {
            rotorParsed.namedNodes.Duct.rotation.y += spec.rotY;
          }
          podGroup.add(rotorParsed.root);
          for (const st of rotorParsed.spinNodes) {
            spinTargets.push({ node: st.node, axis: st.axis, speed: 14.0 });
          }

          const motorParsed = parseGlbHierarchy(liftMotorBuf, T);
          podGroup.add(motorParsed.root);

          newRoot.add(podGroup);
          pods.push({ group: podGroup, basePos: spec.pos, explode: spec.explode });
        }

        craftRig.add(newRoot);

        const canopyNode = fuseParsed.namedNodes.Canopy || null;
        slotGroups = {
          fuselage: fuseParsed.root,
          canopy: canopyNode,
          canopyBasePos: canopyNode ? canopyNode.position.clone() : null,
          frame: frameParsed.root,
          battery: batParsed.root,
          aero: aeroParsed.root,
          power: powerParsed.root,
          pods
        };

        applyExplodeOffsets(explodeProgress);
        fallback.style.display = 'none';
        renderer.domElement.style.display = 'block';
        resize();
        updateCamera();
        renderer.render(scene, camera);
      } catch (err) {
        console.warn('[AF1AX07Viewer] 加载 AX-07 零件失败：', err);
        fallback.style.display = 'flex';
      }
    }

    // 拖拽旋转交互（阻止冒泡到外层游戏画布，不劫持鼠标滚轮）
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.stopPropagation();
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      yaw -= dx * 0.0085;
      pitch = Math.max(-0.22, Math.min(1.22, pitch + dy * 0.0065));
    };
    const onUp = () => { dragging = false; };

    renderer.domElement.addEventListener('pointerdown', onDown);
    global.addEventListener('pointermove', onMove);
    global.addEventListener('pointerup', onUp);

    btnAssembled.addEventListener('click', (e) => {
      e.stopPropagation();
      exploded = false;
      syncUI();
    });
    btnExploded.addEventListener('click', (e) => {
      e.stopPropagation();
      exploded = true;
      syncUI();
    });
    btnSpin.addEventListener('click', (e) => {
      e.stopPropagation();
      autoRotate = !autoRotate;
      syncUI();
    });
    btnRotor.addEventListener('click', (e) => {
      e.stopPropagation();
      spinRotors = !spinRotors;
      syncUI();
    });
    btnZoomOut.addEventListener('click', (e) => {
      e.stopPropagation();
      zoom = Math.max(0.58, zoom / 1.18);
    });
    btnZoomIn.addEventListener('click', (e) => {
      e.stopPropagation();
      zoom = Math.min(2.25, zoom * 1.18);
    });
    btnReset.addEventListener('click', (e) => {
      e.stopPropagation();
      yaw = opts.defaultYaw;
      pitch = opts.defaultPitch;
      zoom = opts.defaultZoom;
      exploded = false;
      syncUI();
    });

    const resize = () => {
      if (disposed || !renderer) return;
      const rect = stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
      const w = Math.max(200, Math.round((rect && rect.width) || stage.clientWidth || container.clientWidth || 500));
      const h = Math.max(180, Math.round((rect && rect.height) || stage.clientHeight || container.clientHeight || 300));
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(resize);
      ro.observe(stage);
    } else {
      global.addEventListener('resize', resize);
    }

    const syncFromGame = () => {
      if (!opts.syncStorage) return;
      const nextEq = readSavedEquipped();
      const changed = Object.keys(DEFAULT_EQUIPPED).some((k) => nextEq[k] !== currentEquipped[k]);
      if (changed) {
        currentEquipped = nextEq;
        loadAssembly(currentEquipped);
      }
    };

    const onCraftUpdated = (e) => {
      const d = e && e.detail;
      let nextEq = null;
      if (d && d.equipped) {
        nextEq = Object.assign({}, DEFAULT_EQUIPPED, d.equipped);
      } else if (d && (d.fuselage || d.rotors || d.battery || d.aero || d.power)) {
        nextEq = Object.assign({}, DEFAULT_EQUIPPED, {
          fuselage: d.fuselage || currentEquipped.fuselage,
          rotors: d.rotors || currentEquipped.rotors,
          battery: d.battery || currentEquipped.battery,
          aero: d.aero || currentEquipped.aero,
          power: d.power || currentEquipped.power
        });
      }
      if (nextEq) {
        const changed = Object.keys(DEFAULT_EQUIPPED).some((k) => nextEq[k] !== currentEquipped[k]);
        if (changed) {
          currentEquipped = nextEq;
          loadAssembly(currentEquipped);
        }
      } else {
        syncFromGame();
      }
    };

    if (opts.syncStorage) {
      global.addEventListener('af1-game:craft-updated', onCraftUpdated);
      global.addEventListener('storage', syncFromGame);
    }

    const tick = (now) => {
      if (!active || disposed) return;
      rafId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      if (autoRotate && !dragging) {
        yaw += dt * 0.42;
      }

      const targetExplode = exploded ? 1 : 0;
      if (Math.abs(explodeProgress - targetExplode) > 0.001) {
        explodeProgress += (targetExplode - explodeProgress) * Math.min(1, dt * 6.5);
        applyExplodeOffsets(explodeProgress);
      }

      if (opts.bob && explodeProgress < 0.05) {
        craftRig.position.y = Math.sin(now * 0.002) * 0.06;
      } else {
        craftRig.position.y += (0 - craftRig.position.y) * Math.min(1, dt * 6);
      }

      if (spinRotors && explodeProgress < 0.3) {
        for (let i = 0; i < spinTargets.length; i++) {
          const st = spinTargets[i];
          st.node.rotateOnAxis(st.axis, st.speed * dt);
        }
      }

      updateCamera();
      renderer.render(scene, camera);
    };

    syncUI();
    resize();
    loadAssembly(currentEquipped);
    rafId = requestAnimationFrame(tick);

    return {
      updateLoadout(eq) {
        if (!eq) return;
        currentEquipped = Object.assign({}, DEFAULT_EQUIPPED, eq);
        loadAssembly(currentEquipped);
      },
      setExploded(val) {
        exploded = Boolean(val);
        syncUI();
      },
      setVisible(val) {
        stage.style.display = val ? 'block' : 'none';
        if (val) resize();
      },
      pause() {
        active = false;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
      },
      resume() {
        if (disposed) return;
        syncFromGame();
        if (active) return;
        active = true;
        lastTime = performance.now();
        resize();
        rafId = requestAnimationFrame(tick);
      },
      syncFromGame,
      resize,
      dispose() {
        disposed = true;
        active = false;
        if (rafId) cancelAnimationFrame(rafId);
        renderer.domElement.removeEventListener('pointerdown', onDown);
        global.removeEventListener('pointermove', onMove);
        global.removeEventListener('pointerup', onUp);
        if (opts.syncStorage) {
          global.removeEventListener('af1-game:craft-updated', onCraftUpdated);
          global.removeEventListener('storage', syncFromGame);
        }
        if (ro) ro.disconnect();
        else global.removeEventListener('resize', resize);
        disposeObject(craftRig);
        renderer.dispose();
        container.innerHTML = '';
      }
    };
  }

  global.AF1AX07Viewer = {
    mount,
    CARD_BASE,
    MODEL_BASE,
    MODEL_JS_BASE
  };
})(window);
