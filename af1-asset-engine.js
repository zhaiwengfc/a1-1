/* ============================================================================
 * AF1 统一 3D 资产加载引擎与注册表模块 (af1-asset-engine.js)
 * ----------------------------------------------------------------------------
 * 设计目标：
 * 1. 全站共享唯一一份零外部依赖的 Three.js r128 二进制 GLB 解析器，消除多处重复解析代码。
 * 2. 面向外部 3D 资产协作（如 ChatGPT 生成的新地图 / 新飞行器 / 新零件），通过
 *    ./game-assets/registry.json 声明式接入，新增赛道地图或机型无需改写加载器代码。
 * 3. 支持多路径容错回退（如 ./game-assets/maps/X.glb -> ./X.glb）、内存级缓存与并发去重。
 * ============================================================================ */
(function (global) {
  'use strict';

  const REGISTRY_URL = './game-assets/registry.json?v=184';

  // 内置默认注册表（确保 registry.json 尚未返回或离线环境时也能零延迟工作）
  const DEFAULT_REGISTRY = {
    version: '1.2',
    maps: {
      sh_bund: {
        name: '上海滨江长直道',
        urls: ['./game-assets/maps/Shanghai-White-Race.glb', './Shanghai-White-Race.glb'],
        scale: 0.24,
        offset: [-95, 0, -38],
        rotationY: 0,
        skyColor: '#C8D0DC',
        style: 'architectural-white',
        fogNear: 980,
        fogFar: 2800,
        cameraFar: 4200,
        hideFloorGrid: true
      },
      sz_bay: {
        name: '深圳湾高速环',
        urls: ['./game-assets/maps/Shenzhen-Bay-White-Race.glb', './Shenzhen-Bay-White-Race.glb'],
        scale: 0.24,
        offset: [-18, 0, -40],
        rotationY: 0,
        skyColor: '#C8D0DC',
        style: 'architectural-white',
        fogNear: 980,
        fogFar: 2800,
        cameraFar: 4200,
        hideFloorGrid: true
      },
      cq_8d: { name: '重庆8D立交', urls: [] },
      zh_coast: { name: '珠海金湾海风环', urls: [] }
    },
    aircraft: {
      ax07: {
        version: '2.0.1', tiers: 5, liveries: ['ion','dive','arctic'],
        lodManifest: './game-assets/ax07-v2/lod/manifest.json',
        manifest: './game-assets/ax07-v2/ion/manifest.json',
        modelsDir: './game-assets/ax07-v2/ion/models/',
        cardsDir: './game-assets/ax07-v2/ion/cards/'
      }
    }
  };

  let registryData = DEFAULT_REGISTRY;
  let registryPromise = null;
  const glbGroupCache = new Map();
  const glbPromiseCache = new Map();
  const mapGroupCache = new Map();
  const mapPromiseCache = new Map();

  function parseGLB(arrayBuffer, options) {
    const THREE = global.THREE;
    if (!THREE) throw new Error('THREE is not loaded');
    const opts = options || {};
    const dv = new DataView(arrayBuffer);
    if (dv.getUint32(0, true) !== 0x46546C67) {
      throw new Error('Invalid GLB magic header');
    }
    const totalLen = dv.getUint32(8, true);
    let offset = 12;
    let jsonChunk = null;
    let binChunk = null;
    while (offset < totalLen && offset + 8 <= arrayBuffer.byteLength) {
      const chunkLen = dv.getUint32(offset, true);
      const chunkType = dv.getUint32(offset + 4, true);
      offset += 8;
      if (chunkType === 0x4E4F534A) {
        const text = new TextDecoder('utf-8').decode(new Uint8Array(arrayBuffer, offset, chunkLen));
        jsonChunk = JSON.parse(text);
      } else if (chunkType === 0x004E4942) {
        binChunk = new Uint8Array(arrayBuffer, offset, chunkLen);
      }
      offset += chunkLen;
    }
    if (!jsonChunk || !binChunk) {
      throw new Error('GLB missing JSON or BIN chunk');
    }

    const gltf = jsonChunk;
    const bufferViews = gltf.bufferViews || [];
    const accessors = gltf.accessors || [];
    const images = gltf.images || [];
    const textures = gltf.textures || [];
    const samplers = gltf.samplers || [];
    const materials = gltf.materials || [];
    const meshes = gltf.meshes || [];
    const nodes = gltf.nodes || [];

    const readAccessor = (accIdx) => {
      const acc = accessors[accIdx];
      const bv = bufferViews[acc.bufferView];
      const compType = acc.componentType;
      const type = acc.type;
      const count = acc.count;
      const numComps = type === 'SCALAR' ? 1 : type === 'VEC2' ? 2 : type === 'VEC3' ? 3 : type === 'VEC4' ? 4 : 16;
      const byteOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const absOffset = binChunk.byteOffset + byteOffset;
      const stride = bv.byteStride || 0;
      const elemSize = compType === 5126 ? 4 : compType === 5125 ? 4 : compType === 5123 ? 2 : 1;

      if (!stride || stride === numComps * elemSize) {
        const total = count * numComps;
        if (compType === 5126) return new Float32Array(binChunk.buffer, absOffset, total);
        if (compType === 5125) return new Uint32Array(binChunk.buffer, absOffset, total);
        if (compType === 5123) return new Uint16Array(binChunk.buffer, absOffset, total);
        if (compType === 5121) return new Uint8Array(binChunk.buffer, absOffset, total);
      }
      const out = compType === 5126 ? new Float32Array(count * numComps)
        : compType === 5125 ? new Uint32Array(count * numComps)
        : compType === 5123 ? new Uint16Array(count * numComps)
        : new Uint8Array(count * numComps);
      const dView = new DataView(binChunk.buffer, binChunk.byteOffset + (bv.byteOffset || 0));
      const baseOff = acc.byteOffset || 0;
      for (let i = 0; i < count; i++) {
        const rowOff = baseOff + i * stride;
        for (let c = 0; c < numComps; c++) {
          const p = rowOff + c * elemSize;
          out[i * numComps + c] = compType === 5126 ? dView.getFloat32(p, true)
            : compType === 5125 ? dView.getUint32(p, true)
            : compType === 5123 ? dView.getUint16(p, true)
            : dView.getUint8(p);
        }
      }
      return out;
    };

    const wrapMode = (w) => (w === 33071 ? THREE.ClampToEdgeWrapping : w === 33648 ? THREE.MirroredRepeatWrapping : THREE.RepeatWrapping);

    const threeTexCache = textures.map((texDef) => {
      const imgDef = images[texDef.source];
      if (!imgDef || imgDef.bufferView == null) return null;
      const bv = bufferViews[imgDef.bufferView];
      const slice = binChunk.slice(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
      const blob = new Blob([slice], { type: imgDef.mimeType || 'image/png' });
      const url = URL.createObjectURL(blob);
      const imgEl = new Image();
      const tex = new THREE.Texture(imgEl);
      const smp = (texDef.sampler != null && samplers[texDef.sampler]) ? samplers[texDef.sampler] : {};
      tex.flipY = false;
      tex.wrapS = wrapMode(smp.wrapS);
      tex.wrapT = wrapMode(smp.wrapT);
      tex.encoding = THREE.sRGBEncoding || tex.encoding;
      imgEl.onload = () => {
        tex.needsUpdate = true;
        URL.revokeObjectURL(url);
      };
      imgEl.onerror = () => { URL.revokeObjectURL(url); };
      imgEl.src = url;
      return tex;
    });

    const getThreeMat = (matIdx, hasVertexColors) => {
      const mDef = materials[matIdx] || {};
      const pbr = mDef.pbrMetallicRoughness || {};
      const texIdx = pbr.baseColorTexture && pbr.baseColorTexture.index;
      const map = (texIdx != null && threeTexCache[texIdx]) ? threeTexCache[texIdx] : null;
      const matOpts = {
        color: 0xFFFFFF,
        roughness: pbr.roughnessFactor != null ? pbr.roughnessFactor : 0.8,
        metalness: pbr.metallicFactor != null ? pbr.metallicFactor : 0.05,
        side: mDef.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
        vertexColors: !!hasVertexColors
      };
      if (map) matOpts.map = map;
      if (pbr.baseColorFactor && pbr.baseColorFactor.length >= 3) {
        matOpts.color = new THREE.Color(pbr.baseColorFactor[0], pbr.baseColorFactor[1], pbr.baseColorFactor[2]);
        if (pbr.baseColorFactor[3] != null && pbr.baseColorFactor[3] < 0.99) {
          matOpts.transparent = true;
          matOpts.opacity = pbr.baseColorFactor[3];
        }
      }
      if (mDef.emissiveFactor && (mDef.emissiveFactor[0] || mDef.emissiveFactor[1] || mDef.emissiveFactor[2])) {
        matOpts.emissive = new THREE.Color(mDef.emissiveFactor[0], mDef.emissiveFactor[1], mDef.emissiveFactor[2]);
      }
      if (mDef.alphaMode === 'BLEND') matOpts.transparent = true;
      if (mDef.alphaMode === 'MASK') matOpts.alphaTest = mDef.alphaCutoff != null ? mDef.alphaCutoff : 0.5;
      return new THREE.MeshStandardMaterial(matOpts);
    };

    const matCache = new Map();
    const buildNode = (nodeIdx) => {
      const nd = nodes[nodeIdx];
      const obj = new THREE.Group();
      obj.name = nd.name || ('node_' + nodeIdx);
      if (Array.isArray(nd.matrix) && nd.matrix.length === 16) {
        const m = new THREE.Matrix4().fromArray(nd.matrix);
        obj.applyMatrix4(m);
      } else {
        if (nd.translation) obj.position.set(nd.translation[0], nd.translation[1], nd.translation[2]);
        if (nd.rotation) obj.quaternion.set(nd.rotation[0], nd.rotation[1], nd.rotation[2], nd.rotation[3]);
        if (nd.scale) obj.scale.set(nd.scale[0], nd.scale[1], nd.scale[2]);
      }
      if (nd.mesh != null && meshes[nd.mesh]) {
        const prims = meshes[nd.mesh].primitives || [];
        prims.forEach((prim) => {
          const attrs = prim.attributes || {};
          if (attrs.POSITION == null) return;
          const geo = new THREE.BufferGeometry();
          const posArr = readAccessor(attrs.POSITION);
          geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
          if (attrs.NORMAL != null) {
            geo.setAttribute('normal', new THREE.BufferAttribute(readAccessor(attrs.NORMAL), 3));
          }
          if (attrs.TEXCOORD_0 != null) {
            geo.setAttribute('uv', new THREE.BufferAttribute(readAccessor(attrs.TEXCOORD_0), 2));
          }
          let hasVC = false;
          if (attrs.COLOR_0 != null) {
            const cAcc = accessors[attrs.COLOR_0];
            const rawC = readAccessor(attrs.COLOR_0);
            const vCount = posArr.length / 3;
            const cStep = cAcc.type === 'VEC4' ? 4 : 3;
            const scale = cAcc.componentType === 5121 ? (1 / 255) : cAcc.componentType === 5123 ? (1 / 65535) : 1;
            const rgb = new Float32Array(vCount * 3);
            for (let i = 0; i < vCount; i++) {
              rgb[i * 3] = rawC[i * cStep] * scale;
              rgb[i * 3 + 1] = rawC[i * cStep + 1] * scale;
              rgb[i * 3 + 2] = rawC[i * cStep + 2] * scale;
            }
            geo.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
            hasVC = true;
          }
          if (prim.indices != null) {
            geo.setIndex(new THREE.BufferAttribute(readAccessor(prim.indices), 1));
          }
          if (attrs.NORMAL == null) geo.computeVertexNormals();
          const mKey = `${prim.material != null ? prim.material : -1}_${hasVC ? 1 : 0}`;
          let mat = matCache.get(mKey);
          if (!mat) {
            mat = getThreeMat(prim.material != null ? prim.material : -1, hasVC);
            matCache.set(mKey, mat);
          }
          obj.add(new THREE.Mesh(geo, mat));
        });
      }
      if (Array.isArray(nd.children)) {
        nd.children.forEach((childIdx) => obj.add(buildNode(childIdx)));
      }
      return obj;
    };

    const root = new THREE.Group();
    root.name = opts.name || 'AF1_GLB_Root';
    const sc = (gltf.scenes && gltf.scenes[gltf.scene || 0]) || { nodes: [] };
    (sc.nodes || []).forEach((nIdx) => root.add(buildNode(nIdx)));
    return root;
  }

  function fetchArrayBufferWithFallback(urls) {
    const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
    const tryIdx = (idx) => {
      if (idx >= list.length) {
        return Promise.reject(new Error('All asset URLs failed: ' + list.join(', ')));
      }
      return global.AF1Graphics.binary(list[idx])
        .catch(() => tryIdx(idx + 1));
    };
    return tryIdx(0);
  }

  function loadGLB(urls, options) {
    const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
    const cacheKey = list.join('|');
    if (!cacheKey) return Promise.resolve(null);
    if (glbGroupCache.has(cacheKey)) return Promise.resolve(glbGroupCache.get(cacheKey));
    if (glbPromiseCache.has(cacheKey)) return glbPromiseCache.get(cacheKey);
    const p = fetchArrayBufferWithFallback(list)
      .then((buf) => {
        const parsed = parseGLB(buf, options);
        glbGroupCache.set(cacheKey, parsed);
        return parsed;
      })
      .catch((err) => {
        glbPromiseCache.delete(cacheKey);
        throw err;
      });
    glbPromiseCache.set(cacheKey, p);
    return p;
  }

  function loadRegistry(url) {
    if (registryPromise) return registryPromise;
    registryPromise = fetch(url || REGISTRY_URL)
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then((json) => {
        if (json && typeof json === 'object') {
          registryData = {
            version: json.version || DEFAULT_REGISTRY.version,
            maps: Object.assign({}, DEFAULT_REGISTRY.maps, json.maps || {}),
            aircraft: Object.assign({}, DEFAULT_REGISTRY.aircraft, json.aircraft || {})
          };
        }
        return registryData;
      })
      .catch(() => registryData);
    return registryPromise;
  }

  function getMapConfig(circuitId) {
    return (registryData && registryData.maps && registryData.maps[circuitId]) || null;
  }

  function getCachedMap(circuitId) {
    return mapGroupCache.get(circuitId) || null;
  }

  function applyArchitecturalWhiteStyle(root) {
    const THREE = global.THREE;
    if (!THREE || !root) return;
    // 严格还原 Shanghai-White.js 的纯白哑光建筑模型材质 + 实时软阴影（无描边线框）
    const whiteClayMat = new THREE.MeshStandardMaterial({
      color: 0xFFFFFF,
      roughness: 1.0,
      metalness: 0.0
    });
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.material = whiteClayMat;
      obj.castShadow = true;
      obj.receiveShadow = true;
    });
  }

  function loadMap(circuitId) {
    if (mapGroupCache.has(circuitId)) return Promise.resolve(mapGroupCache.get(circuitId));
    if (mapPromiseCache.has(circuitId)) return mapPromiseCache.get(circuitId);

    const p = loadRegistry().then(() => {
      const cfg = getMapConfig(circuitId);
      if (!cfg || !Array.isArray(cfg.urls) || !cfg.urls.length) return null;
      return loadGLB(cfg.urls, { name: 'AF1_Map_' + circuitId }).then((grp) => {
        if (!grp) return null;
        if (cfg.style === 'architectural-white') applyArchitecturalWhiteStyle(grp);
        if (typeof cfg.scale === 'number' && cfg.scale !== 1) grp.scale.setScalar(cfg.scale);
        if (Array.isArray(cfg.offset) && cfg.offset.length === 3) {
          grp.position.set(cfg.offset[0], cfg.offset[1], cfg.offset[2]);
        }
        if (typeof cfg.rotationY === 'number' && cfg.rotationY !== 0) grp.rotation.y = cfg.rotationY;
        mapGroupCache.set(circuitId, grp);
        return grp;
      });
    }).catch((err) => {
      console.warn('[AF1AssetEngine] Map load failed for', circuitId, err);
      mapPromiseCache.delete(circuitId);
      return null;
    });

    mapPromiseCache.set(circuitId, p);
    return p;
  }

  global.AF1AssetEngine = {
    parseGLB,
    loadGLB,
    loadRegistry,
    getMapConfig,
    getCachedMap,
    loadMap
  };
})(window);
