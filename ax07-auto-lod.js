/* ============================================================================
 * AX-07R 游隼 · 比赛自动精度动态调整引擎 (ax07-auto-lod.js)
 * ----------------------------------------------------------------------------
 * 1. 基于屏幕投影像素尺寸（span = 5.74m）实时在 4 档精度间平滑切换：
 *    - Marker (0): < 21px 隐藏几何，输出 state.marker (0~1) 驱动排名圆点标记
 *    - Race   (1): 27px~108px 极简远景竞赛壳体（~42KB，适配 12 机同屏高帧率）
 *    - Near   (2): 134px+ 动态对转旋翼近景模型（~160KB，含 4 组对转主桨）
 *    - Full   (3): 跟拍主力机特写自动升至车库高精度模型（可按需启用）
 * 2. 采用互补屏幕空间像素覆盖遮罩（0.25s 过渡），避免透明排序闪烁与深度冲突。
 * 3. 全局按“涂装 × 档位”共享解析后的几何缓存，12 机同屏零重复解析。
 * ============================================================================ */
(function (global) {
  'use strict';

  const LOD_MODEL_BASE = './game-assets/ax07/lod/';
  const VALID_SKINS = new Set(['Ion', 'Dive', 'Arctic']);
  const SKIN_ALIAS = {
    ion: 'Ion',
    dive: 'Dive',
    arctic: 'Arctic',
    Ion: 'Ion',
    Dive: 'Dive',
    Arctic: 'Arctic'
  };
  const LEVELS = ['Marker', 'Race', 'Near', 'Full'];

  // 全局共享解析场景缓存：key = `${skin}:${level}` -> Promise<THREE.Group>
  const parsedCache = new Map();

  function resolveSkin(skin) {
    return SKIN_ALIAS[skin] || 'Ion';
  }

  function screenPixels(T) {
    const p = new T.Vector3();
    const scale = new T.Vector3();
    return function (root, camera, cssHeight, span) {
      const refSpan = typeof span === 'number' ? span : 5.74;
      root.updateWorldMatrix(true, false);
      p.setFromMatrixPosition(root.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
      if (-p.z < camera.near || -p.z > camera.far) return 0;
      scale.setFromMatrixScale(root.matrixWorld);
      const k = Math.max(scale.x, scale.y, scale.z);
      const magnification = Math.abs(camera.projectionMatrix.elements[5]);
      return cssHeight * 0.5 * refSpan * k * magnification / (camera.isPerspectiveCamera ? -p.z : 1);
    };
  }

  function chooseLOD(px, last, limit, fullAt) {
    const maxLim = typeof limit === 'number' ? limit : 3;
    const fullThresh = typeof fullAt === 'number' ? fullAt : 310;
    let n = last < 0 ? 0 : Math.min(last, maxLim);
    const up = [27, 134, fullThresh];
    const down = [21, 108, fullThresh * 0.83];
    while (n < maxLim && px >= up[n]) n++;
    while (n > 0 && px < down[n - 1]) n--;
    return n;
  }

  // 互补屏幕空间像素覆盖遮罩：让两档不透明壳体在 0.25s 内无缝淡入淡出
  function addCoverage(base, range) {
    const m = base.clone();
    m.customProgramCacheKey = () => 'ax07-lod-coverage-1';
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uAxRange = { value: range };
      shader.fragmentShader = 'uniform vec2 uAxRange;\n' + shader.fragmentShader.replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
        if (uAxRange.x > 0.0 || uAxRange.y < 1.0) {
          float axNoise = fract(52.982 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
          if (axNoise < uAxRange.x || axNoise >= uAxRange.y) discard;
        }`
      );
    };
    return m;
  }

  // 零依赖二进制 GLB 解析器（与主站 Three.js r128 兼容，保留 userData.spin / spinX）
  function parseGlbScene(buf, T) {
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
        metalness: typeof p.metallicFactor === 'number' ? Math.min(0.84, p.metallicFactor) : 0.28,
        roughness: typeof p.roughnessFactor === 'number' ? Math.max(0.16, p.roughnessFactor) : 0.42,
        emissive: hasEmissive ? new T.Color(em[0], em[1], em[2]) : (isLight ? new T.Color(bc[0], bc[1], bc[2]) : new T.Color(0, 0, 0)),
        emissiveIntensity: hasEmissive ? 1.15 : (isLight ? 0.75 : 0),
        side: T.DoubleSide,
        transparent: isCanopy || bc[3] < 0.99,
        opacity: isCanopy ? 0.78 : (typeof bc[3] === 'number' ? bc[3] : 1)
      });
    });

    const buildNode = (nodeIdx) => {
      const nodeDef = g.nodes[nodeIdx];
      const group = new T.Group();
      group.name = nodeDef.name || `node_${nodeIdx}`;
      if (Array.isArray(nodeDef.translation)) group.position.fromArray(nodeDef.translation);
      if (Array.isArray(nodeDef.rotation)) group.quaternion.fromArray(nodeDef.rotation);
      if (Array.isArray(nodeDef.scale)) group.scale.fromArray(nodeDef.scale);
      if (nodeDef.extras && typeof nodeDef.extras === 'object') {
        group.userData = Object.assign({}, nodeDef.extras);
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
            : new T.MeshStandardMaterial({ color: 0xCBD5E1, metalness: 0.3, roughness: 0.42 });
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
    return root;
  }

  function loadLodTemplate(skin, level) {
    const T = global.THREE;
    if (!T) return Promise.reject(new Error('THREE is not loaded'));
    const safeSkin = resolveSkin(skin);
    if (!VALID_SKINS.has(safeSkin)) return Promise.reject(new Error(`Unknown skin: ${skin}`));
    const key = `${safeSkin}:${level}`;
    if (parsedCache.has(key)) return parsedCache.get(key);

    const url = `${LOD_MODEL_BASE}AX-07R-${safeSkin}-${level}.glb`;
    const promise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return res.arrayBuffer();
      })
      .then((buf) => parseGlbScene(buf, T))
      .catch((err) => {
        parsedCache.delete(key);
        throw err;
      });
    parsedCache.set(key, promise);
    return promise;
  }

  function createFlightLOD(T, cfg) {
    const Race = cfg.Race;
    const Near = cfg.Near;
    const Full = cfg.Full || null;
    const forwardZ = cfg.forwardZ !== false;
    const fadeSeconds = typeof cfg.fadeSeconds === 'number' ? cfg.fadeSeconds : 0.25;

    const root = new T.Group();
    const axis = new T.Group();
    const owned = [];
    root.add(axis);
    if (forwardZ) axis.rotation.y = Math.PI / 2; // 机鼻从 -X 转为 +Z，匹配赛机 lookAt 朝向

    const pixels = screenPixels(T);
    const items = [null, Race, Near, Full].map((source) => {
      if (!source) return null;
      const model = source.clone(true);
      const spinners = [];
      const range = new T.Vector2(0, 1);
      const mats = new Map();

      function wrapMat(m) {
        if (!mats.has(m)) {
          const clone = addCoverage(m, range);
          mats.set(m, clone);
          owned.push(clone);
        }
        return mats.get(m);
      }

      model.traverse((n) => {
        if (n.isMesh) {
          n.material = Array.isArray(n.material) ? n.material.map(wrapMat) : wrapMat(n.material);
        }
        if (n.userData && (n.userData.spin || n.userData.spinX)) {
          spinners.push(n);
        }
      });

      model.visible = false;
      axis.add(model);
      return { model, spinners, range };
    });

    let target = -1;
    let weights = [0, 0, 0, 0];
    let from = weights.slice();
    let progress = 1;
    const state = { level: '', index: -1, px: 0, marker: 0, transition: false };

    function update(camera, cssHeight, seconds, dt, options) {
      const opts = options || {};
      const limit = typeof opts.limit === 'number' ? opts.limit : 3;
      const lock = opts.lock != null ? opts.lock : null;
      const fullAt = typeof opts.fullAt === 'number' ? opts.fullAt : 310;

      const px = pixels(root, camera, cssHeight);
      const max = Math.min(limit, Full ? 3 : 2);
      const wanted = lock == null ? chooseLOD(px, target, max, fullAt) : Math.min(max, Math.max(0, lock));

      if (wanted !== target) {
        from = weights.slice();
        progress = (target < 0 || fadeSeconds <= 0) ? 1 : 0;
        target = wanted;
      }

      progress = fadeSeconds > 0 ? Math.min(1, progress + Math.max(0, dt) / fadeSeconds) : 1;
      const ease = progress * progress * (3 - 2 * progress);
      let sum = 0;

      for (let i = 0; i < 4; i++) {
        const w = weights[i] = from[i] * (1 - ease) + (target === i ? ease : 0);
        const item = items[i];
        if (item) {
          item.model.visible = w > 0.0001;
          if (item.model.visible) {
            item.range.set(sum, Math.min(1, sum + w));
            for (let j = 0; j < item.spinners.length; j++) {
              const n = item.spinners[j];
              if (n.userData.spin) n.rotation.y = seconds * 8 * n.userData.spin;
              else n.rotation.x = seconds * 13;
            }
          }
        }
        sum += w;
      }

      state.px = px;
      state.index = target;
      state.level = LEVELS[target] || '';
      state.marker = weights[0];
      state.transition = progress < 1;
      return state;
    }

    function dispose() {
      if (root.parent) root.parent.remove(root);
      for (let i = 0; i < owned.length; i++) owned[i].dispose();
      owned.length = 0;
    }

    return { root, update, state, dispose };
  }

  async function spawnRaceCraft(options) {
    const T = global.THREE;
    const opts = options || {};
    const skin = resolveSkin(opts.skin);
    const focus = Boolean(opts.focus);
    const forwardZ = opts.forwardZ !== false;
    const fadeSeconds = typeof opts.fadeSeconds === 'number' ? opts.fadeSeconds : 0.25;

    const [Race, Near, Full] = await Promise.all([
      loadLodTemplate(skin, 'Race'),
      loadLodTemplate(skin, 'Near'),
      focus ? loadLodTemplate(skin, 'Full') : Promise.resolve(null)
    ]);
    return createFlightLOD(T, { Race, Near, Full, forwardZ, fadeSeconds });
  }

  function preloadRacePack(playerSkin) {
    const skins = ['Ion', 'Dive', 'Arctic'];
    const tasks = [];
    for (let i = 0; i < skins.length; i++) {
      tasks.push(loadLodTemplate(skins[i], 'Race').catch(() => null));
      tasks.push(loadLodTemplate(skins[i], 'Near').catch(() => null));
    }
    if (playerSkin) {
      tasks.push(loadLodTemplate(resolveSkin(playerSkin), 'Full').catch(() => null));
    }
    return Promise.all(tasks);
  }

  global.AF1AutoLOD = {
    LEVELS,
    LOD_MODEL_BASE,
    resolveSkin,
    screenPixels,
    chooseLOD,
    createFlightLOD,
    loadLodTemplate,
    spawnRaceCraft,
    preloadRacePack
  };
})(window);
