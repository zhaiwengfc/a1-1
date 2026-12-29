/* ============================================================================
 * AX-07R 游隼 · 离子绿 6 栏模块化 3D 展台组件 (ax07-viewer.js)
 * ----------------------------------------------------------------------------
 * 1. 基于主站已有 Three.js r128，零外部依赖，直接解析二进制 GLB 零件模型。
 * 2. 支持六大核心零件实时换装（机身 / 旋翼 / 电驱 / 电池 / 气动件 / 尾部推进器），
 *    每类 5 档，三套涂装跨品阶混装，拆解时使用所选的六份精细件。
 * 3. 读取 GLB 节点 extras.offset 驱动 6 栏精确拆解，读取 extras.spin / spinX
 *    驱动四组对转主旋翼与尾部推进桨转动。
 * 4. 自动兼容旧版 5 栏本地存档，无痛迁移至 6 栏配置。
 * ============================================================================ */
(function (global) {
  'use strict';

  const LIVERY_BASES = {
    ion:    { models: './game-assets/ax07-v2/ion/models/',        cards: './game-assets/ax07-v2/ion/cards/' },
    dive:   { models: './game-assets/ax07-v2/dive/models/',   cards: './game-assets/ax07-v2/dive/cards/' },
    arctic: { models: './game-assets/ax07-v2/arctic/models/', cards: './game-assets/ax07-v2/arctic/cards/' }
  };
  const MODEL_BASE = LIVERY_BASES.ion.models;
  const MODEL_JS_BASE = './game-assets/ax07/models-js/';
  const CARD_BASE = LIVERY_BASES.ion.cards;

  function resolveLiveryId(id) {
    return (id && LIVERY_BASES[id]) ? id : 'ion';
  }
  const SAVE_KEYS = ['af1_game_save_v1', 'af1_game_state_v3', 'af1_game_state_v2'];
  const WIN_NAME_PREFIX = 'AF1_GAME_SAVE_V1:';

  const SLOT_KEYS = ['body', 'rotor', 'drive', 'battery', 'aero', 'thrust'];

  const DEFAULT_EQUIPPED = {
    body: 'body2',
    rotor: 'rotor3',
    drive: 'drive2',
    battery: 'battery2',
    aero: 'aero2',
    thrust: 'thrust3'
  };

  const VALID_PART_IDS = Object.fromEntries(SLOT_KEYS.map(k =>
    [k,new Set([1,2,3,4,5].map(level=>k+level))]));
  const wholeCard = eq => 'full'+eq.body.slice(-1)+'.webp';

  const LEGACY_PART_MAP = {
    f_std: 'body1', f_sky: 'body2', f_dji: 'body2', f_xpeng: 'body3',
    r_std: 'rotor1', r_gold: 'rotor2', r_dji: 'rotor2', r_plasma: 'rotor3',
    b_std: 'battery1', b_ehang: 'battery2', b_pro: 'battery3',
    a_std: 'aero1', a_xpeng: 'aero2', a_apex: 'aero3',
    p_std: 'thrust1', p_race: 'thrust2', p_fact: 'thrust3'
  };

  function normalizeEquipped(rawEq) {
    const out = Object.assign({}, DEFAULT_EQUIPPED);
    if (!rawEq || typeof rawEq !== 'object') return out;

    const pick = (slot, rawVal) => {
      if (!rawVal || typeof rawVal !== 'string') return;
      const mapped = LEGACY_PART_MAP[rawVal] || rawVal;
      if (VALID_PART_IDS[slot].has(mapped)) out[slot] = mapped;
    };

    pick('body',    rawEq.body || rawEq.fuselage);
    pick('rotor',   rawEq.rotor || rawEq.rotors);
    pick('drive',   rawEq.drive);
    pick('battery', rawEq.battery);
    pick('aero',    rawEq.aero);
    pick('thrust',  rawEq.thrust || rawEq.power);
    return out;
  }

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
        return normalizeEquipped(parsed.craftLoadout.equipped);
      }
      if (parsed && parsed.equipped) {
        return normalizeEquipped(parsed.equipped);
      }
    } catch (_) {}
    return null;
  }

  function readSavedRaw() {
    try {
      if (global.localStorage) {
        for (let i = 0; i < SAVE_KEYS.length; i++) {
          const raw = global.localStorage.getItem(SAVE_KEYS[i]);
          if (raw) return raw;
        }
      }
    } catch (_) {}
    try {
      if (typeof global.name === 'string' && global.name.indexOf(WIN_NAME_PREFIX) === 0) {
        return global.name.slice(WIN_NAME_PREFIX.length);
      }
    } catch (_) {}
    return null;
  }

  function readSavedEquipped() {
    const raw = readSavedRaw();
    const eq = extractEquippedFromRaw(raw);
    return eq || Object.assign({}, DEFAULT_EQUIPPED);
  }

  function readSavedLivery() {
    const raw = readSavedRaw();
    if (!raw) return 'ion';
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.activeLivery === 'string') {
        return resolveLiveryId(parsed.activeLivery);
      }
    } catch (_) {}
    return 'ion';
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

  function fetchGlbBuffer(id, liveryId) {
    const liv = resolveLiveryId(liveryId);
    const cacheKey = `${liv}:${id}`;
    if (bufCache.has(cacheKey)) return bufCache.get(cacheKey);
    const baseDir = LIVERY_BASES[liv].models;
    const isFileProto = Boolean(global.location && global.location.protocol === 'file:');
    const p = (isFileProto
      ? loadViaScript(id)
      : fetch(`${baseDir}${encodeURIComponent(id)}.glb`)
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${cacheKey}`);
            return res.arrayBuffer();
          })

    ).catch((err) => {
      bufCache.delete(cacheKey);
      throw err;
    });
    bufCache.set(cacheKey, p);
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
      const isLight = matName.includes('light') || matName.includes('position');
      const hasEmissive = Boolean(em[0] || em[1] || em[2]);
      return new T.MeshStandardMaterial({
        color: new T.Color(bc[0], bc[1], bc[2]),
        metalness: typeof p.metallicFactor === 'number' ? Math.min(0.86, p.metallicFactor) : 0.28,
        roughness: typeof p.roughnessFactor === 'number' ? Math.max(0.14, p.roughnessFactor) : 0.38,
        emissive: hasEmissive ? new T.Color(em[0], em[1], em[2]) : (isLight ? new T.Color(bc[0], bc[1], bc[2]) : new T.Color(0, 0, 0)),
        emissiveIntensity: hasEmissive ? 1.2 : (isLight ? 0.85 : 0),
        side: T.DoubleSide,
        transparent: isCanopy || bc[3] < 0.99,
        opacity: isCanopy ? 0.78 : (typeof bc[3] === 'number' ? bc[3] : 1)
      });
    });

    const spinNodes = [];
    const explodeNodes = [];
    const namedNodes = {};

    const buildNode = (nodeIdx) => {
      const nodeDef = g.nodes[nodeIdx];
      const group = new T.Group();
      group.name = nodeDef.name || `node_${nodeIdx}`;
      if (nodeDef.name) namedNodes[nodeDef.name] = group;
      if (Array.isArray(nodeDef.translation)) group.position.fromArray(nodeDef.translation);
      if (Array.isArray(nodeDef.rotation)) group.quaternion.fromArray(nodeDef.rotation);
      if (Array.isArray(nodeDef.scale)) group.scale.fromArray(nodeDef.scale);

      const ex = nodeDef.extras;
      if (ex) {
        if (Array.isArray(ex.offset) && ex.offset.length >= 3) {
          explodeNodes.push({
            node: group,
            basePos: group.position.clone(),
            offset: new T.Vector3(ex.offset[0], ex.offset[1], ex.offset[2])
          });
        }
        if (typeof ex.spin === 'number' && ex.spin !== 0) {
          spinNodes.push({
            node: group,
            axis: new T.Vector3(0, 1, 0),
            speed: 14.0 * ex.spin
          });
        } else if (typeof ex.spinX === 'number' && ex.spinX !== 0) {
          spinNodes.push({
            node: group,
            axis: new T.Vector3(1, 0, 0),
            speed: 15.0 * ex.spinX
          });
        } else if (Array.isArray(ex.axis) && ex.axis.length >= 3 && !ex.pitch && !ex.yaw) {
          spinNodes.push({
            node: group,
            axis: new T.Vector3(ex.axis[0], ex.axis[1], ex.axis[2]).normalize(),
            speed: 14.0
          });
        }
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
    return { root, spinNodes, explodeNodes, namedNodes };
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

  const activeInstances = new Set();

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

    const cs = global.getComputedStyle ? global.getComputedStyle(container) : null;
    if (cs && cs.position === 'static') {
      container.style.position = 'relative';
    }

    container.innerHTML = '';
    const stage = document.createElement('div');
    stage.className = 'ax07-stage';

    const fallback = document.createElement('div');
    fallback.className = 'ax07-fallback';
    fallback.innerHTML = `<img src="${CARD_BASE}full2.webp" alt="AX-07R 游隼 3D 模型预览" />`;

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

    // A non-WebGL browser can still inspect the actual equipped components.
    const staticViewer = () => {
      tools.remove();
      stage.classList.add('af1-static-view');
      let eq = normalizeEquipped(opts.equipped || readSavedEquipped());
      let liv = resolveLiveryId(opts.livery || readSavedLivery());
      let parts = false;
      const buttons = modeToggle.querySelectorAll('button');
      buttons[1].textContent = '零件';
      function paint() {
        const base = LIVERY_BASES[liv].cards;
        buttons.forEach((b,i) => {
          b.classList.toggle('is-on', Boolean(i) === parts);
          b.setAttribute('aria-pressed', String(Boolean(i) === parts));
        });
        fallback.classList.toggle('parts', parts);
        fallback.innerHTML = parts ? SLOT_KEYS.map((k,i) =>
          '<figure><img src="'+base+eq[k]+'.webp" alt=""><figcaption>'+
          ['机身','旋翼','电驱','电池','气动','尾推'][i]+'</figcaption></figure>').join('')
          : '<img alt="游隼整机涂装示意图" src="'+base+wholeCard(eq)+'">';
      }
      function updateLoadout(next,skin) {
        eq = normalizeEquipped(next);
        liv = resolveLiveryId(skin);
        paint();
      }
      function syncFromGame() {
        if (opts.syncStorage) {
          opts.equipped = readSavedEquipped(); opts.livery = readSavedLivery();
          updateLoadout(opts.equipped,opts.livery);
        }
      }
      buttons.forEach((b,i) => b.onclick = () => {parts=Boolean(i); paint();});
      paint();
      return {updateLoadout(next,skin){opts.equipped=next;opts.livery=skin;updateLoadout(next,skin);}, syncFromGame, setVisible(v){stage.hidden = !v;},
        pause(){}, resume:syncFromGame, resize(){}, dispose(){stage.remove();},
        setExploded(v){parts=!!v;paint();}, static:true};
    };
    if (opts.staticOnly || (AF1Graphics.lowData() && !opts.force3D)) {
      const poster = staticViewer();
      if (!opts.staticOnly) {
        const load = document.createElement('button');
        load.type = 'button';
        load.className = 'af1-load-model';
        load.textContent = '加载 3D';
        stage.classList.add('af1-save-data');
        stage.appendChild(load);
        load.onclick = () => {
          // Preserve the handle held by the portal when replacing the static stage.
          const live = mount(container, {...opts, force3D:true});
          if (live) Object.assign(poster,live,{static:!!live.static});
        };
      }
      return poster;
    }
    const quality = AF1Graphics.adaptive();
    let renderer = null;
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'default' });
    } catch (err) {
      console.warn('[AF1AX07Viewer] WebGL 不可用，降级为静态渲染图：', err);
      return staticViewer();
    }

    renderer.setPixelRatio(quality.ratio());
    renderer.outputEncoding = T.sRGBEncoding;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.22;
    renderer.setClearColor(0x000000, 0);
    stage.insertBefore(renderer.domElement, fallback);

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(36, 1.6, 0.1, 100);

    // 明亮摄影棚四点布光，充分照亮深紫碳纤与离子绿涂装层次
    scene.add(new T.HemisphereLight(0xFFFFFF, 0xCBD5E1, 1.55));
    const keyLight = new T.DirectionalLight(0xFFFFFF, 1.55);
    keyLight.position.set(-7, 11, 9);
    scene.add(keyLight);

    const fillLight = new T.DirectionalLight(0xE0F2FE, 0.85);
    fillLight.position.set(8, 5, 7);
    scene.add(fillLight);

    const rimLight = new T.DirectionalLight(0xE2E8F0, 0.95);
    rimLight.position.set(6, 7, -10);
    scene.add(rimLight);

    const underLight = new T.DirectionalLight(0xF8FAFC, 0.65);
    underLight.position.set(0, -7, 3);
    scene.add(underLight);

    const craftRig = new T.Group();
    scene.add(craftRig);

    let yaw = opts.defaultYaw;
    let pitch = opts.defaultPitch;
    let zoom = opts.defaultZoom;
    let autoRotate = Boolean(opts.autoRotate);
    let autoRotateSpeed = 0.42;
    let hdMode = Boolean(global.AF1Director && typeof global.AF1Director.isHdMode === 'function' && global.AF1Director.isHdMode());
    let spinRotors = Boolean(opts.spinRotors);
    let exploded = Boolean(opts.exploded);
    let explodeProgress = exploded ? 1 : 0;
    let active = true;
    let lost = false, loaded = false, onScreen = true;
    const observer = typeof IntersectionObserver === 'undefined' ? null :
      new IntersectionObserver(entries => { onScreen = entries[0].isIntersecting; });
    if (observer) observer.observe(stage);
    function showPreview(preview) {
      renderer.domElement.style.display = preview ? 'none' : 'block';
      fallback.style.display = preview ? 'flex' : 'none';
      tools.style.display = modeToggle.style.display = preview ? 'none' : '';
    }
    renderer.domElement.addEventListener('webglcontextlost', e => {
      e.preventDefault();
      lost = true;
      showPreview(true);
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      lost = false;
      showPreview(!loaded);
      resize();
    });
    let disposed = false;
    let rafId = null;
    let lastTime = performance.now();
    let loadSeq = 0, usingPreview = false, wantDetail = false, pending = '', displayed = '';
    const detailButton = document.createElement('button');
    detailButton.type = 'button';
    detailButton.className = 'af1-load-model';
    detailButton.textContent = '高清模型';
    detailButton.hidden = true;
    stage.appendChild(detailButton);
    detailButton.onclick = () => { wantDetail = true; loadAssembly(currentEquipped,currentLivery); };

    let currentEquipped = normalizeEquipped(opts.equipped || readSavedEquipped());
    let currentLivery = resolveLiveryId(opts.livery || readSavedLivery());
    let explodeTargets = [];
    let spinTargets = [];

    const btnAssembled = modeToggle.querySelector('[data-ax07-mode="assembled"]');
    const btnExploded = modeToggle.querySelector('[data-ax07-mode="exploded"]');
    const btnSpin = tools.querySelector('[data-ax07-btn="spin"]');
    const btnRotor = tools.querySelector('[data-ax07-btn="rotor"]');
    const btnZoomOut = tools.querySelector('[data-ax07-btn="zoomOut"]');
    const btnZoomIn = tools.querySelector('[data-ax07-btn="zoomIn"]');
    const btnReset = tools.querySelector('[data-ax07-btn="reset"]');

    function syncUI() {
      if (exploded && (usingPreview || pending.includes('/near/'))) {
        wantDetail = true;
        loadAssembly(currentEquipped,currentLivery);
      }
      btnAssembled.classList.toggle('is-on', !exploded);
      btnExploded.classList.toggle('is-on', exploded);
      btnSpin.classList.toggle('is-on', autoRotate);
      btnSpin.setAttribute('aria-pressed', String(autoRotate));
      btnRotor.classList.toggle('is-on', spinRotors);
      btnRotor.setAttribute('aria-pressed', String(spinRotors));
    }

    function updateCamera() {
      const dist = (exploded && !usingPreview ? 12.6 : 9.2) / zoom;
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
      for (let i = 0; i < explodeTargets.length; i++) {
        const item = explodeTargets[i];
        item.node.position.set(
          item.basePos.x + item.offset.x * e,
          item.basePos.y + item.offset.y * e,
          item.basePos.z + item.offset.z * e
        );
      }
    }

    async function loadAssembly(eq, liveryId) {
      const norm = normalizeEquipped(eq);
      const liv = resolveLiveryId(liveryId || currentLivery);
      const simple = (AF1Graphics.light() || AF1Graphics.lowData()) && !hdMode &&
        global.AX07Flight?.previewNear && !wantDetail && !exploded && location.protocol !== 'file:';
      const ids = SLOT_KEYS.map(k => norm[k]);
      const key = [liv, simple ? 'near' : 'full', ...ids].join('/');
      if (key === pending || (!pending && key === displayed)) return;
      const seq = ++loadSeq;
      pending = key;
      const oldPreview = loaded && usingPreview && displayed === [liv,'near',...ids].join('/');
      detailButton.hidden = simple;
      detailButton.disabled = true;
      detailButton.textContent = '载入中…';
      fallback.querySelector('img').src = LIVERY_BASES[liv].cards+wholeCard(norm);
      if (!oldPreview && loaded) { loaded=false; showPreview(true); }
      const next = new T.Group(), offsets = [], spins = [];
      try {
        const skin = {ion:'Ion',dive:'Dive',arctic:'Arctic'}[liv];
        if (simple) {
          const preview=await global.AX07Flight.previewNear({skin,equipped:norm});
          next.add(preview);
          preview.traverse(node=>{
            const {spin,spinX}=node.userData;
            if (spin) spins.push({node,axis:new T.Vector3(0,1,0),speed:14*spin});
            else if (spinX) spins.push({node,axis:new T.Vector3(1,0,0),speed:15*spinX});
          });
        }
        const buffers = simple ? [] : await Promise.all(ids.map(id => fetchGlbBuffer(id,liv)));
        for (const buf of buffers) {
          if (disposed || seq !== loadSeq) { disposeObject(next); return; }
          const parsed = parseGlbHierarchy(buf, T);
          next.add(parsed.root);
          offsets.push(...parsed.explodeNodes);
          spins.push(...parsed.spinNodes);
          if (!simple && AF1Graphics.light()) await new Promise(resolve => setTimeout(resolve,0));
        }
        if (disposed || seq !== loadSeq) { disposeObject(next); return; }
        while (craftRig.children.length) {
          const old=craftRig.children[0]; craftRig.remove(old); disposeObject(old);
        }
        craftRig.add(next);
        spinTargets = spins;
        explodeTargets = offsets;
        usingPreview = simple;
        loaded = true;
        displayed = key;
        detailButton.hidden = !simple;
        detailButton.textContent = '高清模型';
        applyExplodeOffsets(explodeProgress);
        showPreview(lost);
        if (!lost && active) { resize(); updateCamera(); renderer.render(scene,camera); }
      } catch (err) {
        if (!next.parent) disposeObject(next);
        if (seq !== loadSeq || disposed) return;
        console.warn('[AF1] 模型载入失败，保留预览',err);
        pending = '';
        if (simple) { wantDetail = true; return loadAssembly(norm,liv); }
        if (!oldPreview) { loaded=false; displayed=''; showPreview(true); }
        exploded=false;syncUI();
        detailButton.hidden=false;
        detailButton.textContent='重试加载';
      } finally {
        if (seq === loadSeq) {pending=''; detailButton.disabled=false;}
      }
    }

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
    global.addEventListener('pointercancel', onUp);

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
      const pr = hdMode
        ? Math.min(4, Math.max(global.devicePixelRatio || 1, 1080 / Math.max(320, w)))
        : quality.ratio();
      renderer.setPixelRatio(pr);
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
      if (!active || !opts.syncStorage) return;
      const nextEq = readSavedEquipped();
      const nextLiv = readSavedLivery();
      const changed = (nextLiv !== currentLivery) || SLOT_KEYS.some((k) => nextEq[k] !== currentEquipped[k]);
      if (changed) {
        currentEquipped = nextEq;
        currentLivery = nextLiv;
        loadAssembly(currentEquipped, currentLivery);
      }
    };

    const onCraftUpdated = (e) => {
      if (!active) return; // Reconcile the saved loadout on resume.
      const d = e && e.detail;
      let nextEq = null;
      const nextLiv = (d && d.livery) ? resolveLiveryId(d.livery) : currentLivery;
      if (d && d.equipped) {
        nextEq = normalizeEquipped(d.equipped);
      } else if (d && (d.body || d.rotor || d.drive || d.battery || d.aero || d.thrust || d.fuselage || d.rotors || d.power)) {
        nextEq = normalizeEquipped(Object.assign({}, currentEquipped, d));
      }
      if (nextEq) {
        const changed = (nextLiv !== currentLivery) || SLOT_KEYS.some((k) => nextEq[k] !== currentEquipped[k]);
        if (changed) {
          currentEquipped = nextEq;
          currentLivery = nextLiv;
          loadAssembly(currentEquipped, currentLivery);
        }
      } else if (nextLiv !== currentLivery) {
        currentLivery = nextLiv;
        loadAssembly(currentEquipped, currentLivery);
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
      if (lost || !loaded || !onScreen || document.hidden) return;
      if (!hdMode && AF1Graphics.light() && now-lastTime < 32) return;
      if (quality.sample(now,hdMode)) resize();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      if (autoRotate && !dragging) {
        yaw += dt * autoRotateSpeed;
      }

      const targetExplode = exploded && !usingPreview ? 1 : 0;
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
    showPreview(true);
    resize();
    loadAssembly(currentEquipped);
    rafId = requestAnimationFrame(tick);

    const api = {
      updateLoadout(eq, liveryId) {
        if (!eq) return;
        currentEquipped = normalizeEquipped(eq);
        if (liveryId) currentLivery = resolveLiveryId(liveryId);
        loadAssembly(currentEquipped, currentLivery);
      },
      setExploded(val) {
        exploded = Boolean(val);
        syncUI();
      },
      setVisible(val) {
        stage.style.display = val ? 'block' : 'none';
        if (val) { api.resume(); resize(); } else api.pause();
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
        if (active) { syncFromGame(); return; }
        active = true;
        syncFromGame();
        lastTime = performance.now();
        resize();
        rafId = requestAnimationFrame(tick);
      },
      syncFromGame,
      resize,
      getCameraState() {
        return { yaw, pitch, zoom, exploded };
      },
      setCameraState(s) {
        if (!s) return;
        if (typeof s.yaw === 'number') yaw = s.yaw;
        if (typeof s.pitch === 'number') pitch = s.pitch;
        if (typeof s.zoom === 'number') zoom = s.zoom;
        if (typeof s.exploded === 'boolean') exploded = s.exploded;
        syncUI();
        updateCamera();
      },
      setAutoRotate(speed) {
        const sp = Number(speed) || 0;
        if (sp > 0) {
          autoRotate = true;
          autoRotateSpeed = sp;
        } else {
          autoRotate = false;
          autoRotateSpeed = 0.42;
        }
        syncUI();
      },
      setHdMode(flag) {
        hdMode = Boolean(flag);
        if (hdMode && usingPreview) loadAssembly(currentEquipped,currentLivery);
        resize();
      },
      resetCamera() {
        yaw = opts.defaultYaw;
        pitch = opts.defaultPitch;
        zoom = opts.defaultZoom;
        exploded = false;
        autoRotate = Boolean(opts.autoRotate);
        autoRotateSpeed = 0.42;
        syncUI();
        updateCamera();
      },
      getCanvas() {
        return renderer ? renderer.domElement : null;
      },
      dispose() {
        activeInstances.delete(api);
        disposed = true;
        active = false;
        if (rafId) cancelAnimationFrame(rafId);
        renderer.domElement.removeEventListener('pointerdown', onDown);
        global.removeEventListener('pointermove', onMove);
        global.removeEventListener('pointerup', onUp);
        global.removeEventListener('pointercancel', onUp);
        if (observer) observer.disconnect();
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
    activeInstances.add(api);
    return api;
  }

  global.AF1AX07Viewer = {
    mount,
    getInstances: () => Array.from(activeInstances),
    normalizeEquipped,
    SLOT_KEYS,
    DEFAULT_EQUIPPED,
    CARD_BASE,
    MODEL_BASE,
    MODEL_JS_BASE
  };
})(window);
