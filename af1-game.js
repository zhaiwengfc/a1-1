/* ============================================================================
   AF1 游戏板块核心引擎 (af1-game.js)
   依赖加载顺序：three.min.js (r128) -> af1-craft-3d.js -> af1-game.js
   生命周期 API：window.AF1Game.mount() / pause() / resume() / resize() / syncSoundState()
   说明：已移除 window.onload 自动启动，需在主站切换到游戏标签页时按需调用 mount()/resume()。
   ============================================================================ */
(function () {
  'use strict';

  if (typeof window.soundEnabled === 'undefined') {
    window.soundEnabled = true;
  }

  const STORAGE_KEY = 'af1_game_save_v1';
  const LEGACY_KEYS = ['af1_game_state_v3', 'af1_game_state_v2'];
  const WIN_NAME_PREFIX = 'AF1_GAME_SAVE_V1:';
  const F1_POINTS = [15, 12, 10, 8, 6, 4, 2, 1, 0, 0, 0, 0];
  // 真实世界比例标定（城市白模 1m = 0.24 单位，东方明珠 468m≈112.3 / 春笋 392m≈94.2）：
  // 1) 赛道与立体维修区整体升高至高空（基准 Y=122，约 508m 净空，彻底越过城市建筑群）
  // 2) 赛道、管桶比赛范围与维修系统整体等比例放大 2.2 倍
  // 3) 比赛飞行器按亿航 EH216-S 载人 eVTOL（翼展 ~5.7m）真实建筑比例缩放（0.34）
  const TRACK_XZ_SCALE = 2.2;
  const TRACK_Y_SCALE = 1.8;
  const TRACK_ALT_BASE = 122;
  const CRAFT_WORLD_SCALE = 0.34;
  const BAY07_GLB_URL = './game-assets/pit/AF1-Bay07.glb';
  const BAY07_DISTANT_GLB_URL = './game-assets/pit/AF1-Bay07-Distant.glb';
  const OPEN_TRACK_BASE_URL = './game-assets/tracks/';
  const CRAFT_GEAR_OFFSET = 0.21; // 固定接地基准（AX-07R Full min.y=-0.6095 × 0.34 ≈ 0.2072）
  let bay07TemplatePromise = null;
  let bay07DistantTemplatePromise = null;
  const openTrackBundlePromises = new Map();

  function loadBay07Template() {
    if (bay07TemplatePromise) return bay07TemplatePromise;
    if (!window.AF1AssetEngine || typeof window.AF1AssetEngine.loadGLB !== 'function') {
      return Promise.resolve(null);
    }
    bay07TemplatePromise = window.AF1AssetEngine.loadGLB([BAY07_GLB_URL], { name: 'AF1_Bay07_Template' })
      .catch((err) => {
        console.warn('[AF1Game] Bay 07 模型加载失败，保留占位维修站：', err);
        bay07TemplatePromise = null;
        return null;
      });
    return bay07TemplatePromise;
  }

  function loadBay07DistantTemplate() {
    if (bay07DistantTemplatePromise) return bay07DistantTemplatePromise;
    if (!window.AF1AssetEngine || typeof window.AF1AssetEngine.loadGLB !== 'function') {
      return Promise.resolve(null);
    }
    bay07DistantTemplatePromise = window.AF1AssetEngine.loadGLB([BAY07_DISTANT_GLB_URL], { name: 'AF1_Bay07_Distant_Template' })
      .catch((err) => {
        console.warn('[AF1Game] 远景维修站模型加载失败，回退占位维修站：', err);
        bay07DistantTemplatePromise = null;
        return null;
      });
    return bay07DistantTemplatePromise;
  }

  function loadOpenTrackBundle(circuitId) {
    if (!circuitId || !window.AF1AssetEngine || typeof window.AF1AssetEngine.loadGLB !== 'function') {
      return Promise.resolve(null);
    }
    if (openTrackBundlePromises.has(circuitId)) return openTrackBundlePromises.get(circuitId);
    const glbUrl = OPEN_TRACK_BASE_URL + circuitId + '.glb';
    const jsonUrl = OPEN_TRACK_BASE_URL + circuitId + '.json';
    const p = Promise.all([
      window.AF1AssetEngine.loadGLB([glbUrl], { name: 'AF1_OpenTrack_' + circuitId }),
      fetch(jsonUrl, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null))
    ]).then(([glb, data]) => {
      if (!glb || !data || !data.routes || !Array.isArray(data.bays)) return null;
      return { glb, data };
    }).catch((err) => {
      console.warn('[AF1Game] Open Circuit 04 赛道资产加载失败，保留程序化赛道：', circuitId, err);
      openTrackBundlePromises.delete(circuitId);
      return null;
    });
    openTrackBundlePromises.set(circuitId, p);
    return p;
  }

  function attachDistantBayToRig(bay, bayRig, cfg, expectedCircuitId) {
    loadBay07DistantTemplate().then((tpl) => {
      if (!tpl || builtCircuitId !== expectedCircuitId || !bay.parent) return;
      const model = tpl.clone(true);
      model.name = 'AF1_Bay07_Distant_' + cfg.id;
      model.traverse((o) => {
        if (o && o.isMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.color && o.material) {
          o.material.vertexColors = true;
        }
      });
      bay.add(model);
      bay.updateWorldMatrix(true, true);
      bayRig.distantModel = model;
      bayRig.deckLocalY = 2.75;
      if (!bayRig.bay07) {
        const anchor = model.getObjectByName('LANDING_ANCHOR');
        if (anchor) {
          const up = new THREE.Vector3(0, 1, 0).transformDirection(anchor.matrixWorld);
          const deck = anchor.getWorldPosition(new THREE.Vector3());
          bayRig.bayTopPos.copy(deck.clone().addScaledVector(up, CRAFT_GEAR_OFFSET));
          bayRig.deckWorldPos = deck;
        }
      }
      const highOn = Boolean(bayRig.bay07 && bayRig.bay07.model && bayRig.bay07.model.visible);
      model.visible = !highOn;
      if (bayRig.cubeMesh) bayRig.cubeMesh.visible = false;
      if (bayRig.teamStripe) bayRig.teamStripe.visible = false;
      if (bayRig.padRing) bayRig.padRing.visible = false;
      if (bayRig.signMesh) bayRig.signMesh.position.y = 7.8;
    });
  }

  function cloneGroupMaterials(group) {
    const mats = [];
    if (!group) return mats;
    group.traverse((o) => {
      if (o && o.isMesh && o.material) {
        if (Array.isArray(o.material)) {
          o.material = o.material.map((m) => (m && typeof m.clone === 'function' ? m.clone() : m));
          o.material.forEach((m) => { if (m) mats.push(m); });
        } else if (typeof o.material.clone === 'function') {
          o.material = o.material.clone();
          mats.push(o.material);
        }
      }
    });
    return mats;
  }

  function attachBay07ToRig(bay, bayRig, cfg, expectedCircuitId) {
    loadBay07Template().then((tpl) => {
      if (!tpl || builtCircuitId !== expectedCircuitId || !bay.parent) return;
      const model = tpl.clone(true);
      model.name = 'AF1_Bay07_Instance_' + cfg.id;
      bay.add(model);
      bay.updateWorldMatrix(true, true);

      const anchor = model.getObjectByName('LANDING_ANCHOR');
      if (anchor) {
        const up = new THREE.Vector3(0, 1, 0).transformDirection(anchor.matrixWorld);
        const deck = anchor.getWorldPosition(new THREE.Vector3());
        const target = deck.clone().addScaledVector(up, CRAFT_GEAR_OFFSET);
        bayRig.bayTopPos.copy(target);
        bayRig.deckWorldPos = deck;
      }
      bayRig.deckLocalY = 2.75;

      // 默认主赛场保持轻量化简化维修站，触发英雄画面（进站特写）时再实时切为高精度 Bay 07
      model.visible = false;

      // 独立克隆队色与三色信号灯材质，避免后续多站串色
      const teamMats = cloneGroupMaterials(model.getObjectByName('TEAM_COLOR'));
      teamMats.forEach((m) => {
        if (m.color) m.color.setHex(cfg.hex);
        if (m.emissive) {
          m.emissive.setHex(cfg.hex);
          m.emissiveIntensity = cfg.isPlayer ? 0.55 : 0.3;
        }
      });

      const sigRedMats = cloneGroupMaterials(model.getObjectByName('SIGNAL_RED'));
      const sigYellowMats = cloneGroupMaterials(model.getObjectByName('SIGNAL_YELLOW'));
      const sigGreenMats = cloneGroupMaterials(model.getObjectByName('SIGNAL_GREEN'));

      const arms = ['FL', 'FR', 'RL', 'RR'].map((prefix) => {
        const shoulder = model.getObjectByName(prefix + '_Shoulder');
        const elbow = model.getObjectByName(prefix + '_Elbow');
        const wrist = model.getObjectByName(prefix + '_Wrist');
        const tool = model.getObjectByName(prefix + '_Tool');
        return {
          shoulder,
          elbow,
          wrist,
          tool,
          shoulderRestX: shoulder ? shoulder.rotation.x : 0,
          elbowRestX: elbow ? elbow.rotation.x : 0,
          wristRestX: wrist ? wrist.rotation.x : 0
        };
      });

      const lift = model.getObjectByName('BATTERY_LIFT');
      bayRig.bay07 = {
        model,
        arms,
        lift,
        liftRestY: lift ? lift.position.y : 2.75,
        liftLoweredY: 2.20,
        armBlend: 0,
        sigRedMats,
        sigYellowMats,
        sigGreenMats,
        lastSignal: ''
      };
    });
  }

  function setBay07Signal(b7, mode) {
    if (!b7 || b7.lastSignal === mode) return;
    b7.lastSignal = mode;
    const apply = (mats, on, hex) => {
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i];
        if (m.emissive) {
          m.emissive.setHex(on ? hex : 0x111827);
          m.emissiveIntensity = on ? 1.85 : 0.05;
        }
      }
    };
    apply(b7.sigRedMats, mode === 'red', 0xEF4444);
    apply(b7.sigYellowMats, mode === 'yellow', 0xFACC15);
    apply(b7.sigGreenMats, mode === 'green', 0x22C55E);
  }

  function setBay07HighDetail(bayRig, highDetail) {
    if (!bayRig || !bayRig.bay07) return;
    const on = Boolean(highDetail);
    bayRig.bay07.model.visible = on;
    if (bayRig.distantModel) {
      bayRig.distantModel.visible = !on;
      if (bayRig.cubeMesh) bayRig.cubeMesh.visible = false;
      if (bayRig.teamStripe) bayRig.teamStripe.visible = false;
      if (bayRig.padRing) bayRig.padRing.visible = false;
      if (bayRig.signMesh) bayRig.signMesh.position.y = 7.8;
    } else {
      if (bayRig.cubeMesh) bayRig.cubeMesh.visible = !on;
      if (bayRig.teamStripe) bayRig.teamStripe.visible = !on;
      if (bayRig.padRing) bayRig.padRing.visible = !on;
      if (bayRig.signMesh) {
        bayRig.signMesh.position.y = on ? 7.8 : ((bayRig.cubeSize || 10.5) + 5.8);
      }
    }
  }

  // 主画面维修阶段电影级运镜状态（无额外画中画、不强制切视角，专注提升主赛场跟随质量）
  const pitCamSmoothFwd = new THREE.Vector3(0, 0, 1);
  let pitCamSmoothFwdInit = false;
  let pitCamLastPhase = '';
  let pitCamPhaseElapsed = 0;

  function computeMainPitFollowCamera(playerPilot, dt, d) {
    const { pos, tan } = getPilot3DTransform(playerPilot);
    const fwd = tan.clone().normalize();

    // 维护稳定的水平前向基准，彻底消除垂直下潜/垂降时的万向节抖动与视角翻转
    const horizFwd = new THREE.Vector3(fwd.x, 0, fwd.z);
    if (horizFwd.lengthSq() > 0.015) {
      horizFwd.normalize();
      if (!pitCamSmoothFwdInit) {
        pitCamSmoothFwd.copy(horizFwd);
        pitCamSmoothFwdInit = true;
      } else {
        pitCamSmoothFwd.lerp(horizFwd, 1 - Math.exp(-5.5 * dt)).normalize();
      }
    } else if (!pitCamSmoothFwdInit) {
      pitCamSmoothFwd.set(0, 0, 1);
      pitCamSmoothFwdInit = true;
    }

    const phase = playerPilot.pitPhase || 'entry';
    if (phase !== pitCamLastPhase) {
      pitCamLastPhase = phase;
      pitCamPhaseElapsed = 0;
    } else {
      pitCamPhaseElapsed += dt;
    }

    const side = new THREE.Vector3().crossVectors(pitCamSmoothFwd, worldUp);
    if (side.lengthSq() < 1e-4) side.set(1, 0, 0);
    side.normalize();

    const bayRig = pitBayRigs.get(playerPilot.id);
    const bayTop = (bayRig && bayRig.bayTopPos) ? bayRig.bayTopPos : pos;
    const hub = pitHubCenter || pos;
    const outDir = new THREE.Vector3(bayTop.x - hub.x, 0, bayTop.z - hub.z);
    if (outDir.lengthSq() < 1e-4) outDir.set(1, 0, 0);
    outDir.normalize();
    const bayRight = new THREE.Vector3().crossVectors(worldUp, outDir).normalize();

    // 保留玩家滚轮缩放手感（d ∈ [0, 42] 映射为柔和的景别系数）
    const zoomScale = 0.78 + (Math.max(0, Math.min(42, d)) / 42) * 0.58;
    const vertness = Math.min(1, Math.abs(fwd.y));

    const camPos = new THREE.Vector3();
    const lookPos = pos.clone();
    let fov = 50;
    let posRate = 5.2;
    let lookRate = 8.5;

    if (phase === 'entry') {
      // 阶段 1：高架分岔水平进站 → 90° 弯折 → 垂直中心井下行
      const backDist = (10.5 + vertness * 5.2) * zoomScale;
      const sideShift = (3.0 + vertness * 5.6) * zoomScale;
      const upShift = (3.8 + vertness * 6.0) * zoomScale;
      camPos.copy(pos)
        .addScaledVector(pitCamSmoothFwd, -backDist)
        .addScaledVector(side, sideShift)
        .add(new THREE.Vector3(0, upShift, 0));
      lookPos.copy(pos).addScaledVector(fwd, 5.5);
      fov = 52 - vertness * 3;
      posRate = 5.8;
      lookRate = 9.5;
    } else if (phase === 'approach') {
      // 阶段 2：中心分流口 → 等距曲线对准 Bay 07 降落
      const t = Math.max(0, Math.min(1, playerPilot.pitSubProgress || 0));
      const ease = t * t * (3 - 2 * t);
      const rOut = (11.5 - ease * 1.4) * zoomScale;
      const rSide = (9.2 - ease * 1.6) * zoomScale;
      const hUp = (7.2 - ease * 2.4) * zoomScale;
      camPos.copy(bayTop)
        .addScaledVector(outDir, rOut)
        .addScaledVector(bayRight, rSide)
        .add(new THREE.Vector3(0, hUp, 0));
      lookPos.lerpVectors(pos, bayTop, 0.25 + ease * 0.45);
      lookPos.y += 0.35;
      fov = 46;
      posRate = 4.6;
      lookRate = 8.2;
    } else if (phase === 'service') {
      // 阶段 3：Bay 07 停稳换电作业（四机械臂 + 换电升降台 + 黄灯）
      const arcAngle = 0.58 - Math.min(1, pitCamPhaseElapsed * 0.22) * 0.96;
      const r = 10.6 * zoomScale;
      const radVec = outDir.clone().multiplyScalar(Math.cos(arcAngle))
        .addScaledVector(bayRight, Math.sin(arcAngle));
      camPos.copy(bayTop)
        .addScaledVector(radVec, r)
        .add(new THREE.Vector3(0, 4.4 * zoomScale, 0));
      lookPos.copy(bayTop).add(new THREE.Vector3(0, 0.55, 0));
      fov = 43;
      posRate = 4.0;
      lookRate = 7.5;
    } else if (phase === 'release_wait') {
      // 阶段 4：换电完毕悬停站顶 + 红灯等待官方放飞许可
      camPos.copy(bayTop)
        .addScaledVector(outDir, 11.4 * zoomScale)
        .addScaledVector(bayRight, -5.0 * zoomScale)
        .add(new THREE.Vector3(0, 3.6 * zoomScale, 0));
      lookPos.lerpVectors(pos, hub, 0.14);
      lookPos.y = pos.y - 0.35;
      fov = 45;
      posRate = 4.4;
      lookRate = 8.0;
    } else if (phase === 'exit_funnel') {
      // 阶段 5：绿灯放飞 → 切入中心蓝色下潜出口
      const t = Math.max(0, Math.min(1, playerPilot.pitSubProgress || 0));
      camPos.copy(pos)
        .addScaledVector(outDir, (9.4 - t * 1.5) * zoomScale)
        .addScaledVector(bayRight, (5.2 - t * 1.8) * zoomScale)
        .add(new THREE.Vector3(0, (5.8 + t * 1.8) * zoomScale, 0));
      lookPos.copy(pos).addScaledVector(fwd, 4.2);
      fov = 49;
      posRate = 5.4;
      lookRate = 9.0;
    } else {
      // 阶段 6：单弧离站下潜（Y=120 → Y=90）→ 爬升加速汇入主赛道 u=0.03
      const u = Math.max(0, Math.min(1, playerPilot.pitProgress || 0));
      const exitBlend = Math.max(0, Math.min(1, (u - 0.65) / 0.35));
      const backDist = ((10.8 + vertness * 4.0) * zoomScale) * (1 - exitBlend) + Math.max(8, d) * exitBlend;
      const sideShift = (-4.4 * (1 - exitBlend) * (0.45 + vertness * 0.55)) * zoomScale;
      const upShift = ((3.4 + vertness * 5.2) * zoomScale) * (1 - exitBlend) + (0.42 + d * 0.21) * exitBlend;
      camPos.copy(pos)
        .addScaledVector(pitCamSmoothFwd, -backDist)
        .addScaledVector(side, sideShift)
        .add(new THREE.Vector3(0, upShift, 0));
      lookPos.copy(pos).addScaledVector(fwd, 6.0 + exitBlend * 22.0);
      fov = 53 + exitBlend * (64 - (d / 42) * 6 - 53);
      posRate = 6.2 + exitBlend * 3.5;
      lookRate = 9.5 + exitBlend * 4.0;
    }

    return {
      camPos,
      lookPos,
      fov,
      posLerp: 1 - Math.exp(-posRate * dt),
      lookLerp: 1 - Math.exp(-lookRate * dt)
    };
  }

  // 4 条风格迥异的巡回分站立体赛道（按分站自动轮换）
  const CIRCUITS = [
    {
      id: 'sz_bay',
      name: '深圳湾高速环',
      trait: '长直道极速 · 尾流优势',
      glassHex: 0x38BDF8,
      railHex: 0x0284C7,
      straightBias: 1.04,
      cornerDrag: 0.72,
      brakingZones: [[0.22, 0.32], [0.58, 0.67], [0.78, 0.85]],
      drsZones: [[0.02, 0.20], [0.40, 0.56]],
      points: [
        [-84, 22,  136], [-88, 25,   16], [-78, 44, -112], [  0, 52, -168],
        [ 82, 46, -124], [ 88, 24,  -18], [ 46, 32,   48], [ 96, 22,  112],
        [ 78, 22,  166], [ -6, 22,  168]
      ]
    },
    {
      id: 'cq_8d',
      name: '重庆 8D 立体环',
      trait: '高落差发卡弯 · 考验制动',
      glassHex: 0x818CF8,
      railHex: 0x4F46E5,
      straightBias: 0.98,
      cornerDrag: 0.64,
      brakingZones: [[0.18, 0.30], [0.44, 0.56], [0.68, 0.80]],
      drsZones: [[0.03, 0.16], [0.58, 0.66]],
      points: [
        [-80, 22,  138], [-92, 34,   34], [-42, 66,  -56], [-84, 78, -142],
        [ 14, 68, -172], [ 90, 48,  -98], [ 34, 54,  -12], [ 96, 28,   74],
        [ 76, 22,  164], [ -4, 22,  168]
      ]
    },
    {
      id: 'sh_bund',
      name: '上海滨江长直道',
      trait: '双超长直道 · 强攻超车',
      glassHex: 0x2DD4BF,
      railHex: 0x0D9488,
      straightBias: 1.06,
      cornerDrag: 0.70,
      brakingZones: [[0.26, 0.36], [0.72, 0.82]],
      drsZones: [[0.02, 0.24], [0.42, 0.68]],
      points: [
        [-88, 22,  140], [-92, 24,  -12], [-86, 30, -148], [-12, 36, -176],
        [ 86, 34, -152], [ 94, 26,  -20], [ 92, 24,   98], [ 76, 22,  166],
        [ 24, 22,  168], [-32, 22,  166]
      ]
    },
    {
      id: 'zh_coast',
      name: '珠海金湾海风环',
      trait: '连续高速 S 弯 · 均衡能耗',
      glassHex: 0x60A5FA,
      railHex: 0x2563EB,
      straightBias: 1.01,
      cornerDrag: 0.68,
      brakingZones: [[0.20, 0.30], [0.50, 0.60], [0.76, 0.84]],
      drsZones: [[0.02, 0.18], [0.34, 0.48]],
      points: [
        [-82, 22,  136], [-90, 28,   28], [-54, 46,  -62], [-72, 54, -148],
        [ 18, 48, -166], [ 84, 40,  -94], [ 52, 36,   10], [ 98, 26,   94],
        [ 76, 22,  166], [ -6, 22,  168]
      ]
    }
  ];

  function getLeagueConfig() {
    if (state.selectedLeague === 'af3') return { label: 'AF3', aiMult: 0.94, prizeMult: 1.0 };
    if (state.selectedLeague === 'af2') return { label: 'AF2', aiMult: 1.00, prizeMult: 1.3 };
    return { label: 'AF1', aiMult: 1.05, prizeMult: 1.8 };
  }

  function getCurrentCircuit() {
    if (state.selectedCircuitId) {
      const hit = CIRCUITS.find(c => c.id === state.selectedCircuitId);
      if (hit) return hit;
    }
    return CIRCUITS[(Math.max(1, state.round) - 1) % CIRCUITS.length];
  }

  // =========================================================================
  // 六大飞行器零件分类库（AX-07R 游隼 · 离子绿：每类均含灰/蓝/橙三级稀有度）
  // =========================================================================
  const LIVERIES = [
    { id: 'ion',    label: '离子绿', ready: true, swatch: ['#261E47', '#A3E635'], modelsDir: './game-assets/ax07/models/',        cardsDir: './game-assets/ax07/cards/' },
    { id: 'dive',   label: '俯冲橙', ready: true, swatch: ['#EA580C', '#334155'], modelsDir: './game-assets/ax07/dive/models/',   cardsDir: './game-assets/ax07/dive/cards/' },
    { id: 'arctic', label: '冰川蓝', ready: true, swatch: ['#F8FAFC', '#2563EB'], modelsDir: './game-assets/ax07/arctic/models/', cardsDir: './game-assets/ax07/arctic/cards/' }
  ];

  function getLiveryDef(id) {
    return LIVERIES.find(l => l.id === id && l.ready) || LIVERIES[0];
  }

  const PART_CATEGORIES = [
    { key: 'body',    label: '机身', shortLabel: '机身' },
    { key: 'rotor',   label: '旋翼（不含电机）', shortLabel: '旋翼' },
    { key: 'drive',   label: '电驱（电子调速器和电机）', shortLabel: '电驱' },
    { key: 'battery', label: '电池', shortLabel: '电池' },
    { key: 'aero',    label: '气动件', shortLabel: '气动件' },
    { key: 'thrust',  label: '尾部推进器', shortLabel: '尾部推进器' }
  ];

  const PARTS_CATALOG = [
    // 1. 机身 (Body)
    { id: 'body1',    cat: 'body',    level: 1, rarity: 'basic', name: '流线单体壳', brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x261E47, accentHex: 0x84CC16, speedAdd: 0,  price: 800,  obtain: 'buy', desc: '平滑肩罩，保留机鼻编号和大面积深紫机身。' },
    { id: 'body2',    cat: 'body',    level: 2, rarity: 'mid',   name: '导流侧舱',   brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E1B4B, accentHex: 0xA3E635, speedAdd: 6,  price: 2200, obtain: 'buy', desc: '侧面增加导流边，绿色肩罩带三道进气口。' },
    { id: 'body3',    cat: 'body',    level: 3, rarity: 'high',  name: '双层侧翼',   brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xBEF264, speedAdd: 12, price: 3800, obtain: 'buy', desc: '肩部五道开口，侧舱双层导流片，座舱背部加强筋。' },

    // 2. 旋翼（不含电机） (Rotor)
    { id: 'rotor1',   cat: 'rotor',   level: 1, rarity: 'basic', name: '四叶旋翼',   brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x334155, accentHex: 0x94A3B8, vfxHex: 0x84CC16, speedAdd: 0,  price: 700,  obtain: 'buy', desc: '深色平滑护环，整套含四组旋翼。' },
    { id: 'rotor2',   cat: 'rotor',   level: 2, rarity: 'mid',   name: '五叶旋翼',   brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E1B4B, accentHex: 0xA855F7, vfxHex: 0x38BDF8, speedAdd: 5,  price: 2000, obtain: 'buy', desc: '中等后掠桨叶，紫色双层护唇。' },
    { id: 'rotor3',   cat: 'rotor',   level: 3, rarity: 'high',  name: '六叶旋翼',   brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xCBD5E1, vfxHex: 0xA3E635, speedAdd: 10, price: 3600, obtain: 'buy', desc: '大后掠窄桨叶，银色分段护缘和三道识别刻线。' },

    // 3. 电驱（电子调速器和电机） (Drive)
    { id: 'drive1',   cat: 'drive',   level: 1, rarity: 'basic', name: '封闭电驱',   brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x334155, accentHex: 0x94A3B8, speedAdd: 0,  price: 750,  obtain: 'buy', desc: '一体式电机与电调壳，底部设接口。' },
    { id: 'drive2',   cat: 'drive',   level: 2, rarity: 'mid',   name: '环肋电驱',   brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E293B, accentHex: 0x38BDF8, speedAdd: 5,  price: 2100, obtain: 'buy', desc: '四圈水平散热肋，底部换成鳍片盖板。' },
    { id: 'drive3',   cat: 'drive',   level: 3, rarity: 'high',  name: '纵鳍电驱',   brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xFB923C, speedAdd: 11, price: 3700, obtain: 'buy', desc: '纵向银色散热鳍、外露铜管和底置电调。' },

    // 4. 电池 (Battery)
    { id: 'battery1', cat: 'battery', level: 1, rarity: 'basic', name: '标准电池舱', brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x334155, accentHex: 0x84CC16, speedAdd: 0,  price: 850,  obtain: 'buy', desc: '单块上盖，双端子及侧面锁扣。' },
    { id: 'battery2', cat: 'battery', level: 2, rarity: 'mid',   name: '三段电池舱', brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E293B, accentHex: 0x38BDF8, speedAdd: 5,  price: 2100, obtain: 'buy', desc: '三块上盖，侧护板及底部加强带。' },
    { id: 'battery3', cat: 'battery', level: 3, rarity: 'high',  name: '铜管电池舱', brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xFB923C, speedAdd: 10, price: 3500, obtain: 'buy', desc: '双侧铜管、中央冷板和分层护边。' },

    // 5. 气动件 (Aero)
    { id: 'aero1',    cat: 'aero',    level: 1, rarity: 'basic', name: '短翼套件',   brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x261E47, accentHex: 0x84CC16, speedAdd: 0,  price: 750,  obtain: 'buy', desc: '短前翼配小角度外倾双尾翼。' },
    { id: 'aero2',    cat: 'aero',    level: 2, rarity: 'mid',   name: '后掠套件',   brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E1B4B, accentHex: 0x38BDF8, speedAdd: 6,  price: 2200, obtain: 'buy', desc: '弯曲前翼和中等外倾的 V 尾。' },
    { id: 'aero3',    cat: 'aero',    level: 3, rarity: 'high',  name: '展翼套件',   brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xFB923C, speedAdd: 11, price: 3600, obtain: 'buy', desc: '上翘前翼配宽展 V 尾，保留黑色后缘活动舵面。' },

    // 6. 尾部推进器 (Thrust)
    { id: 'thrust1',  cat: 'thrust',  level: 1, rarity: 'basic', name: '短筒尾推',   brand: 'AX-07R 普通', brandCode: 'T1', bodyHex: 0x334155, accentHex: 0xCBD5E1, speedAdd: 0,  price: 900,  obtain: 'buy', desc: '紧凑光面短涵道，五叶推进桨。' },
    { id: 'thrust2',  cat: 'thrust',  level: 2, rarity: 'mid',   name: '分段尾推',   brand: 'AX-07R 稀有', brandCode: 'T2', bodyHex: 0x1E1B4B, accentHex: 0xA855F7, speedAdd: 8,  price: 2500, obtain: 'buy', desc: '八段紫色包覆件和七叶推进桨。' },
    { id: 'thrust3',  cat: 'thrust',  level: 3, rarity: 'high',  name: '钛环尾推',   brand: 'AX-07R 史诗', brandCode: 'T3', bodyHex: 0x0F172A, accentHex: 0xFB923C, speedAdd: 15, price: 4200, obtain: 'buy', desc: '十四片银色外甲、九叶推进桨及双层尾缘。' }
  ];

  const LEGACY_CAT_MAP = { fuselage: 'body', rotors: 'rotor', battery: 'battery', aero: 'aero', power: 'thrust' };
  const LEGACY_PART_MAP = {
    f_std: 'body1', f_sky: 'body2', f_dji: 'body2', f_xpeng: 'body3',
    r_std: 'rotor1', r_gold: 'rotor2', r_dji: 'rotor2', r_plasma: 'rotor3',
    b_std: 'battery1', b_ehang: 'battery2', b_pro: 'battery3',
    a_std: 'aero1', a_xpeng: 'aero2', a_apex: 'aero3',
    p_std: 'thrust1', p_race: 'thrust2', p_fact: 'thrust3'
  };

  function getPartDef(id) {
    const mapped = LEGACY_PART_MAP[id] || id;
    return PARTS_CATALOG.find(x => x.id === mapped) || PARTS_CATALOG[0];
  }

  function normalizeCatKey(cat) {
    const mapped = LEGACY_CAT_MAP[cat] || cat;
    return PART_CATEGORIES.some(c => c.key === mapped) ? mapped : 'body';
  }

  function normalizeEquipped(rawEq) {
    const def = getDefaultLoadout().equipped;
    if (!rawEq || typeof rawEq !== 'object') return { ...def };
    const out = { ...def };
    const assign = (slot, val) => {
      if (!val || typeof val !== 'string') return;
      const id = LEGACY_PART_MAP[val] || val;
      if (PARTS_CATALOG.some(p => p.id === id && p.cat === slot)) out[slot] = id;
    };
    assign('body',    rawEq.body || rawEq.fuselage);
    assign('rotor',   rawEq.rotor || rawEq.rotors);
    assign('drive',   rawEq.drive);
    assign('battery', rawEq.battery);
    assign('aero',    rawEq.aero);
    assign('thrust',  rawEq.thrust || rawEq.power);
    return out;
  }

  function normalizeWear(rawWear) {
    const def = getDefaultLoadout().wear;
    if (!rawWear || typeof rawWear !== 'object') return { ...def };
    const clamp = (v) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(0, Math.min(100, Math.round(v))) : 100;
    return {
      body:    clamp(rawWear.body    !== undefined ? rawWear.body    : rawWear.fuselage),
      rotor:   clamp(rawWear.rotor   !== undefined ? rawWear.rotor   : rawWear.rotors),
      drive:   clamp(rawWear.drive),
      battery: clamp(rawWear.battery),
      aero:    clamp(rawWear.aero),
      thrust:  clamp(rawWear.thrust  !== undefined ? rawWear.thrust  : rawWear.power)
    };
  }

  function normalizeInventory(rawInv) {
    const out = getDefaultInventory();
    if (!rawInv || typeof rawInv !== 'object') return out;
    const hasNewKeys = Object.keys(rawInv).some(k => PARTS_CATALOG.some(p => p.id === k));
    if (hasNewKeys) {
      const merged = {};
      PARTS_CATALOG.forEach(p => {
        if (typeof rawInv[p.id] === 'number' && rawInv[p.id] >= 0) merged[p.id] = rawInv[p.id];
      });
      return { ...out, ...merged };
    }
    // 旧 5 栏存档库存自动折算迁移
    Object.entries(rawInv).forEach(([k, v]) => {
      const mapped = LEGACY_PART_MAP[k];
      if (mapped && typeof v === 'number' && v > 0) {
        out[mapped] = Math.max(out[mapped] || 0, v);
      }
    });
    return out;
  }

  // 一队一机：12 支独立车队（玩家 1 机 + 11 位独立对手）
  const PILOT_ROSTER = [
    { id: 'p0',  teamName: 'zava',              name: 'zavaEV1',   short: 'zavaEV1', isPlayer: true,  hex: 0xFACC15, badgeColor: '#EAB308', skill: 1.00 },
    { id: 'p1',  teamName: '苍穹翼队',          name: '苍穹 · 蓝翼', short: 'SKY',   isPlayer: false, hex: 0x0284C7, badgeColor: '#0284C7', skill: 1.01 },
    { id: 'p2',  teamName: '苍鹰动力',          name: '维斯 · 鹰隼', short: 'VER',   isPlayer: false, hex: 0x64748B, badgeColor: '#64748B', skill: 1.02 },
    { id: 'p3',  teamName: '疾风航空',          name: '佩雷 · 疾风', short: 'PER',   isPlayer: false, hex: 0x475569, badgeColor: '#475569', skill: 0.98 },
    { id: 'p4',  teamName: '赤焰涵道',          name: '勒克 · 赤影', short: 'LEC',   isPlayer: false, hex: 0xDC2626, badgeColor: '#DC2626', skill: 1.01 },
    { id: 'p5',  teamName: '烈焰厂队',          name: '赛恩 · 烈焰', short: 'SAI',   isPlayer: false, hex: 0xB91C1C, badgeColor: '#B91C1C', skill: 0.99 },
    { id: 'p6',  teamName: '极光低空',          name: '汉密 · 极光', short: 'HAM',   isPlayer: false, hex: 0x9333EA, badgeColor: '#9333EA', skill: 1.01 },
    { id: 'p7',  teamName: '银箭竞速',          name: '拉塞 · 银箭', short: 'RUS',   isPlayer: false, hex: 0x7E22CE, badgeColor: '#7E22CE', skill: 0.98 },
    { id: 'p8',  teamName: '翡翠旋翼',          name: '诺里 · 翠刃', short: 'NOR',   isPlayer: false, hex: 0x059669, badgeColor: '#059669', skill: 1.00 },
    { id: 'p9',  teamName: '疾翼推进',          name: '皮亚 · 疾翼', short: 'PIA',   isPlayer: false, hex: 0x047857, badgeColor: '#047857', skill: 0.97 },
    { id: 'p10', teamName: '钛银风洞',          name: '阿隆 · 钛翼', short: 'ALO',   isPlayer: false, hex: 0xEA580C, badgeColor: '#EA580C', skill: 0.99 },
    { id: 'p11', teamName: '破风气动',          name: '斯托 · 破风', short: 'STR',   isPlayer: false, hex: 0xC2410C, badgeColor: '#C2410C', skill: 0.96 }
  ];

  const AudioFX = {
    ctx: null,
    humOsc1: null,
    humOsc2: null,
    humGain: null,
    humFilter: null,
    isEnabled() { return window.soundEnabled !== false; },
    init() {
      if (!this.ctx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) this.ctx = new Ctx();
      }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    },
    ensureMotorHum() {
      if (!this.isEnabled()) return;
      this.init();
      if (!this.ctx || this.humOsc1) return;
      try {
        const o1 = this.ctx.createOscillator();
        const o2 = this.ctx.createOscillator();
        const flt = this.ctx.createBiquadFilter();
        const gain = this.ctx.createGain();
        o1.type = 'triangle';
        o2.type = 'sine';
        o1.frequency.value = 110;
        o2.frequency.value = 220;
        flt.type = 'lowpass';
        flt.frequency.value = 420;
        gain.gain.value = 0.0001;
        o1.connect(flt);
        o2.connect(flt);
        flt.connect(gain);
        gain.connect(this.ctx.destination);
        o1.start();
        o2.start();
        this.humOsc1 = o1;
        this.humOsc2 = o2;
        this.humFilter = flt;
        this.humGain = gain;
      } catch (e) {}
    },
    updateMotorHum(active, speedKmh, inSlipstream, inBoost) {
      if (!active || !this.isEnabled()) {
        if (this.humGain && this.ctx) {
          this.humGain.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.08);
        }
        return;
      }
      if (!this.humOsc1) this.ensureMotorHum();
      if (!this.humOsc1 || !this.ctx) return;
      try {
        const norm = Math.max(0, Math.min(1.25, speedKmh / 300));
        const baseFreq = 95 + norm * 175 + (inSlipstream ? 22 : 0) + (inBoost ? 34 : 0);
        const t = this.ctx.currentTime;
        this.humOsc1.frequency.setTargetAtTime(baseFreq, t, 0.06);
        this.humOsc2.frequency.setTargetAtTime(baseFreq * 1.98, t, 0.06);
        this.humFilter.frequency.setTargetAtTime(320 + norm * 650, t, 0.08);
        const targetVol = speedKmh > 10 ? (0.016 + norm * 0.018) : 0.004;
        this.humGain.gain.setTargetAtTime(targetVol, t, 0.08);
      } catch (e) {}
    },
    tone(freq, type, dur, vol = 0.09, endFreq = null) {
      if (!this.isEnabled()) return;
      this.init();
      if (!this.ctx) return;
      try {
        const o = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        o.type = type;
        o.frequency.setValueAtTime(freq, this.ctx.currentTime);
        if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, this.ctx.currentTime + dur);
        g.gain.setValueAtTime(vol, this.ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + dur);
        o.connect(g); g.connect(this.ctx.destination);
        o.start(); o.stop(this.ctx.currentTime + dur);
      } catch (e) {}
    },
    click() { this.tone(560, 'triangle', 0.05, 0.08, 780); },
    redLight() { this.tone(440, 'sine', 0.14, 0.10); },
    lightsOut() { this.tone(880, 'sawtooth', 0.30, 0.12, 1320); },
    perfectLaunch() {
      this.tone(660, 'triangle', 0.12, 0.12, 990);
      setTimeout(() => this.tone(1046, 'triangle', 0.22, 0.12, 1568), 90);
    },
    weatherAlert() {
      this.tone(520, 'sine', 0.16, 0.09, 390);
      setTimeout(() => this.tone(390, 'sine', 0.20, 0.08, 520), 150);
    },
    checkeredFlag() {
      this.tone(587, 'triangle', 0.12, 0.11);
      setTimeout(() => this.tone(784, 'triangle', 0.12, 0.11), 110);
      setTimeout(() => this.tone(1175, 'triangle', 0.28, 0.12), 220);
    },
    scAlert() { this.tone(680, 'square', 0.22, 0.09, 480); },
    pitGun() { this.tone(320, 'sawtooth', 0.18, 0.10, 900); }
  };

  const state = {
    viewMode: 'lobby',
    activePartCat: 'body',
    activeLivery: 'ion',
    round: 1,
    selectedLeague: 'af1',
    selectedCircuitId: 'sh_bund',
    totalLaps: 6,
    racesCompleted: 0,
    winsCount: 0,
    phase: 'grid',
    simSpeed: 1,
    paused: false,
    camMode: 'manager',       // 'manager' (俯瞰高空缩放) | 'race' (驾驶员POV <-> 全管径追尾)
    camHeight: 96,
    targetCamHeight: 96,
    raceCamDist: 6.5,
    targetRaceCamDist: 6.5,
    showroomYaw: 0.65,
    showroomZoom: 11.2,
    draggingShowroom: false,
    managerYaw: 0.42,
    managerPitch: 0.72,
    draggingManagerCam: false,
    dragMovedDist: 0,
    suppressNextClick: false,
    lastDragX: 0,
    lastDragY: 0,
    startCompound: 'soft',
    pitSelectedComp: 'medium',
    coins: 12500,
    checkedInDate: '',
    claimedQuests: {},
    // 仓库备用库存（不含当前已装在主力赛机上的部件）
    inventory: {
      body1: 1, body3: 1,
      rotor1: 1, rotor2: 1,
      drive1: 1, drive3: 1,
      battery1: 1, battery3: 1,
      aero1: 1, aero3: 1,
      thrust1: 1, thrust2: 1
    },
    // 玩家唯一主力赛机当前 6 大分类装配与寿命 (0~100%)
    craftLoadout: {
      equipped: { body: 'body2', rotor: 'rotor3', drive: 'drive2', battery: 'battery2', aero: 'aero2', thrust: 'thrust3' },
      wear:     { body: 100,     rotor: 100,      drive: 100,      battery: 100,      aero: 100,     thrust: 100 }
    },
    safetyDroneActive: false,
    pitReleaseQueue: [],
    pitExitOccupantId: null,
    pitReleaseSeq: 0,
    safetyDroneTimer: 0,
    safetyDroneProgress: 0,
    fastestLapTime: 999,
    fastestLapPilotId: null,
    finishCounter: 0,
    raceElapsed: 0,
    playerFinishCountdown: -1,
    launchWindowOpen: false,
    launchWindowStartMs: 0,
    launchWindowTimer: null,
    weatherType: 'clear',
    weatherSchedule: [],
    weatherStageIdx: 0,
    rivalPilotId: 'p2',
    lapBannerTimer: null,
    pilots: [],
    seasonPoints: {},
    rafId: null,
    lastTs: 0,
    uiAccum: 0
  };

  PILOT_ROSTER.forEach(p => { state.seasonPoints[p.id] = 0; });
  function $(id) { return document.getElementById(id); }

  function getCraftTotalDurability() {
    const w = state.craftLoadout.wear;
    const sum = PART_CATEGORIES.reduce((acc, c) => acc + (typeof w[c.key] === 'number' ? w[c.key] : 100), 0);
    return Math.round(sum / PART_CATEGORIES.length);
  }

  function getCraftBaseTopSpeed() {
    const eq = state.craftLoadout.equipped;
    let bonus = 0;
    PART_CATEGORIES.forEach(c => { bonus += (getPartDef(eq[c.key]).speedAdd || 0); });
    return 275 + bonus;
  }

  function getPartRarity(item) {
    if (!item) return 'basic';
    if (item.rarity === 'high' || item.rarity === 'mid' || item.rarity === 'basic') return item.rarity;
    if (item.level === 3) return 'high';
    if (item.level === 2) return 'mid';
    return 'basic';
  }

  function getRarityCardStyle(rarity, muted = false) {
    const op = muted ? 'opacity:0.74;' : '';
    if (rarity === 'high') {
      return `background:linear-gradient(155deg,#FFF7ED 0%,#FFEDD5 48%,#FED7AA 100%);border-color:#FB923C;box-shadow:0 2px 10px rgba(251,146,60,0.22);${op}`;
    }
    if (rarity === 'mid') {
      return `background:linear-gradient(155deg,#F0F9FF 0%,#E0F2FE 48%,#BAE6FD 100%);border-color:#38BDF8;box-shadow:0 2px 10px rgba(56,189,248,0.20);${op}`;
    }
    return `background:linear-gradient(155deg,#F8FAFC 0%,#F1F5F9 52%,#E2E8F0 100%);border-color:#CBD5E1;box-shadow:0 2px 8px rgba(148,163,184,0.14);${op}`;
  }

  function getWearBarColor(wear) {
    if (wear >= 65) return '#22C55E'; // 绿色：良好
    if (wear >= 30) return '#EAB308'; // 黄色：中度损耗
    return '#EF4444';                 // 红色：重度损耗
  }

  function getCraftOverallRating() {
    let score = 100;
    PART_CATEGORIES.forEach(c => {
      const def = getPartDef(state.craftLoadout.equipped[c.key]);
      if (!def) return;
      const tier = getPartRarity(def);
      const tierBonus = tier === 'high' ? 12 : tier === 'mid' ? 6 : 0;
      score += (def.speedAdd || 0) * 2 + tierBonus;
    });
    return Math.round(score);
  }

  function getDefaultInventory() {
    return {
      body1: 1, body3: 1,
      rotor1: 1, rotor2: 1,
      drive1: 1, drive3: 1,
      battery1: 1, battery3: 1,
      aero1: 1, aero3: 1,
      thrust1: 1, thrust2: 1
    };
  }

  function getDefaultLoadout() {
    return {
      equipped: { body: 'body2', rotor: 'rotor3', drive: 'drive2', battery: 'battery2', aero: 'aero2', thrust: 'thrust3' },
      wear:     { body: 100,     rotor: 100,      drive: 100,      battery: 100,      aero: 100,     thrust: 100 }
    };
  }

  function updateSaveIndicator(label) {
    const el = $('af1GameSaveStatusText');
    if (el) el.textContent = label;
  }

  function buildRaceSnapshot() {
    if (state.viewMode !== 'race' || state.phase !== 'racing' || !state.pilots.length) return null;
    return {
      phase: 'racing',
      simSpeed: state.simSpeed,
      camMode: state.camMode,
      camHeight: state.targetCamHeight,
      raceCamDist: state.targetRaceCamDist,
      safetyDroneActive: state.safetyDroneActive,
      safetyDroneTimer: state.safetyDroneTimer,
      safetyDroneProgress: state.safetyDroneProgress,
      fastestLapTime: state.fastestLapTime,
      fastestLapPilotId: state.fastestLapPilotId,
      finishCounter: state.finishCounter,
      raceElapsed: state.raceElapsed,
      weatherSchedule: state.weatherSchedule,
      preferMap,
      pitReleaseQueue: state.pitReleaseQueue.slice(),
      pilots: state.pilots.map(p => ({
        id: p.id,
        rank: p.rank,
        lap: p.lap,
        progress: p.progress,
        totalDistance: p.totalDistance,
        laneOffset: p.laneOffset,
        targetLane: p.targetLane,
        speedKmh: p.speedKmh,
        pace: p.pace,
        altitude: p.altitude,
        currentAltVisual: p.currentAltVisual,
        compound: p.compound,
        usedCompounds: Array.from(p.usedCompounds || [p.compound]),
        battery: p.battery,
        wear: { ...p.wear },
        powerUnit: p.powerUnit,
        pitRequested: p.pitRequested,
        pitNextComp: p.pitNextComp,
        inPit: p.inPit,
        pitPhase: p.pitPhase,
        pitProgress: p.pitProgress,
        pitSubProgress: p.pitSubProgress,
        pitDockBlend: p.pitDockBlend,
        pitTimer: p.pitTimer,
        dnf: p.dnf,
        finished: p.finished,
        finishOrder: p.finishOrder,
        finishTime: p.finishTime,
        bestLap: p.bestLap,
        trackLimitWarns: p.trackLimitWarns || 0,
        penaltyTimer: p.penaltyTimer || 0
      }))
    };
  }

  function savePersistentState(includeRace = false) {
    if (window.AF1Director && typeof window.AF1Director.isIsolated === 'function' && window.AF1Director.isIsolated()) return;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const payload = {
      version: 1,
      savedAt: `${hh}:${mm}:${ss}`,
      round: state.round,
      selectedLeague: state.selectedLeague,
      selectedCircuitId: state.selectedCircuitId,
      racesCompleted: state.racesCompleted,
      winsCount: state.winsCount,
      coins: state.coins,
      checkedInDate: state.checkedInDate,
      claimedQuests: state.claimedQuests,
      activePartCat: state.activePartCat,
      activeLivery: state.activeLivery,
      startCompound: state.startCompound,
      pitSelectedComp: state.pitSelectedComp,
      camMode: state.camMode,
      soundEnabled: window.soundEnabled !== false,
      inventory: state.inventory,
      craftLoadout: state.craftLoadout,
      seasonPoints: state.seasonPoints,
      activeRace: includeRace ? buildRaceSnapshot() : null
    };
    const raw = JSON.stringify(payload);
    try { localStorage.setItem(STORAGE_KEY, raw); } catch (e) {}
    try {
      if (typeof window.name === 'string' && (window.name === '' || window.name.startsWith(WIN_NAME_PREFIX))) {
        window.name = WIN_NAME_PREFIX + raw;
      }
    } catch (e) {}
    updateSaveIndicator(`已自动存档 ${hh}:${mm}`);
  }

  function readRawSave() {
    try {
      const primary = localStorage.getItem(STORAGE_KEY);
      if (primary) return primary;
      for (const k of LEGACY_KEYS) {
        const leg = localStorage.getItem(k);
        if (leg) return leg;
      }
    } catch (e) {}
    try {
      if (typeof window.name === 'string' && window.name.startsWith(WIN_NAME_PREFIX)) {
        return window.name.slice(WIN_NAME_PREFIX.length);
      }
    } catch (e) {}
    return null;
  }

  let pendingRestoredRace = null;

  function loadPersistentState() {
    try {
      const raw = readRawSave();
      if (!raw) {
        updateSaveIndicator('新建档案 · 自动存档');
        return;
      }
      const data = JSON.parse(raw);
      if (typeof data.round === 'number' && data.round >= 1) state.round = data.round;
      if (typeof data.selectedLeague === 'string') state.selectedLeague = data.selectedLeague;
      if (typeof data.selectedCircuitId === 'string') state.selectedCircuitId = data.selectedCircuitId;
      if (typeof data.racesCompleted === 'number') state.racesCompleted = data.racesCompleted;
      if (typeof data.winsCount === 'number') state.winsCount = data.winsCount;
      if (typeof data.coins === 'number') state.coins = data.coins;
      if (typeof data.checkedInDate === 'string') state.checkedInDate = data.checkedInDate;
      if (data.claimedQuests) state.claimedQuests = data.claimedQuests;
      if (typeof data.activePartCat === 'string') state.activePartCat = normalizeCatKey(data.activePartCat);
      if (typeof data.activeLivery === 'string') state.activeLivery = getLiveryDef(data.activeLivery).id;
      if (typeof data.startCompound === 'string') state.startCompound = data.startCompound;
      if (typeof data.pitSelectedComp === 'string') state.pitSelectedComp = data.pitSelectedComp;
      if (data.camMode === 'race' || data.camMode === 'manager') state.camMode = data.camMode;
      if (typeof data.soundEnabled === 'boolean') {
        window.soundEnabled = data.soundEnabled;
        const sb = $('af1GameGlobalSoundBtn');
        if (sb) sb.textContent = window.soundEnabled ? '音效：开' : '音效：关';
      }
      if (data.inventory) state.inventory = normalizeInventory(data.inventory);
      if (data.craftLoadout && data.craftLoadout.equipped) {
        state.craftLoadout = {
          equipped: normalizeEquipped(data.craftLoadout.equipped),
          wear: normalizeWear(data.craftLoadout.wear)
        };
      }
      if (data.seasonPoints) state.seasonPoints = { ...state.seasonPoints, ...data.seasonPoints };
      if (data.activeRace && data.activeRace.phase === 'racing' && Array.isArray(data.activeRace.pilots)) {
        pendingRestoredRace = data.activeRace;
      }
      updateSaveIndicator(data.savedAt ? `已恢复存档 (${data.savedAt})` : `已恢复 · 第 ${state.round} 站`);
    } catch (e) {}
  }

  function resetPersistentState() {
    state.round = 1;
    state.selectedCircuitId = 'sh_bund';
    state.racesCompleted = 0;
    state.winsCount = 0;
    state.coins = 12500;
    state.checkedInDate = '';
    state.claimedQuests = {};
    state.activePartCat = 'body';
    state.activeLivery = 'ion';
    state.startCompound = 'soft';
    state.pitSelectedComp = 'medium';
    state.inventory = getDefaultInventory();
    state.craftLoadout = getDefaultLoadout();
    PILOT_ROSTER.forEach(p => { state.seasonPoints[p.id] = 0; });
    pendingRestoredRace = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
    try {
      if (typeof window.name === 'string' && window.name.startsWith(WIN_NAME_PREFIX)) window.name = '';
    } catch (e) {}
    savePersistentState(false);
    setViewMode('lobby');
    updateSaveIndicator('档案已重置');
  }

  function restoreActiveRaceSnapshot(snap) {
    initRaceGrid();
    state.phase = 'racing';
    state.paused = true;
    state.simSpeed = snap.simSpeed || 1;
    state.camMode = snap.camMode === 'race' ? 'race' : 'manager';
    state.targetCamHeight = snap.camHeight || 56;
    state.camHeight = state.targetCamHeight;
    state.targetRaceCamDist = Number.isFinite(snap.raceCamDist) ? snap.raceCamDist : 14;
    state.raceCamDist = state.targetRaceCamDist;
    state.safetyDroneActive = !!snap.safetyDroneActive;
    state.safetyDroneTimer = snap.safetyDroneTimer || 0;
    state.safetyDroneProgress = snap.safetyDroneProgress || 0;
    state.fastestLapTime = snap.fastestLapTime || 999;
    state.fastestLapPilotId = snap.fastestLapPilotId || null;
    state.finishCounter = snap.finishCounter || 0;
    state.raceElapsed = snap.raceElapsed || 0;
    if (Array.isArray(snap.weatherSchedule) && snap.weatherSchedule.length === 3 &&
        snap.weatherSchedule.every(x => x && Number.isFinite(x.startAt) && ['clear','tailwind','windshear','rain'].includes(x.type))) {
      state.weatherSchedule = snap.weatherSchedule;
    }
    state.weatherStageIdx = state.weatherSchedule.filter(x => x.startAt <= state.raceElapsed).length - 1;
    state.weatherStageIdx = Math.max(0,state.weatherStageIdx);
    state.weatherType = state.weatherSchedule[state.weatherStageIdx].type;
    updateWeatherBadgeUI();

    const nowSec = performance.now() / 1000;
    snap.pilots.forEach(sp => {
      const p = state.pilots.find(x => x.id === sp.id);
      if (!p) return;
      Object.assign(p, {
        rank: sp.rank,
        lap: sp.lap,
        progress: sp.progress,
        totalDistance: sp.totalDistance,
        laneOffset: sp.laneOffset,
        targetLane: sp.targetLane,
        speedKmh: sp.speedKmh,
        pace: sp.pace,
        altitude: sp.altitude,
        currentAltVisual: sp.currentAltVisual,
        compound: sp.compound,
        usedCompounds: new Set(sp.usedCompounds || [sp.compound]),
        battery: sp.battery,
        wear: sp.wear,
        powerUnit: sp.powerUnit,
        pitRequested: sp.pitRequested,
        pitNextComp: sp.pitNextComp,
        inPit: sp.inPit,
        pitPhase: sp.pitPhase || 'none',
        pitProgress: sp.pitProgress || 0,
        pitSubProgress: sp.pitSubProgress || 0,
        pitDockBlend: sp.pitDockBlend || 0,
        pitTimer: sp.pitTimer,
        dnf: sp.dnf,
        finished: sp.finished,
        finishOrder: sp.finishOrder || 0,
        finishTime: sp.finishTime || 0,
        bestLap: sp.bestLap,
        trackLimitWarns: sp.trackLimitWarns || 0,
        penaltyTimer: sp.penaltyTimer || 0,
        lapStartTime: nowSec
      });
    });

    const waiting = state.pilots.filter(p => p.inPit && p.pitPhase === 'release_wait').map(p => p.id);
    const queue = Array.isArray(snap.pitReleaseQueue) ? snap.pitReleaseQueue : [];
    state.pitReleaseQueue = [...new Set([...queue.filter(id => waiting.includes(id)), ...waiting])];
    const exiting = state.pilots.find(p => p.inPit && (p.pitPhase === 'exit_funnel' || (p.pitPhase === 'exit' && p.pitProgress < 0.92)));
    state.pitExitOccupantId = exiting?.id || null;
    setLightsBoxVisible(false);
    syncTopRaceControls();

    const p0 = state.pilots.find(x => x.id === 'p0');
    if (p0) {
      $('af1GameLapCounter').textContent = String(Math.min(state.totalLaps, p0.lap));
      setRadio(`已自动恢复第 ${state.round} 站比赛记忆（第 ${p0.lap} 圈 · 暂处于暂停状态），点击「继续」恢复比赛！`);
    }
    renderTimingTower();
    syncPlayerCardUI();
    syncCameraDockButtons();
  }

  // =========================================================================
  // SHARED THREE.JS 3D RENDERER (STATIC AERO DISCS — ZERO ROTOR SPIN OVERHEAD)
  // =========================================================================
  let scene, camera, renderer, showroomGroup, trackGroup, circuitDynamicGroup, weatherFxGroup, rainLines, windLines, pitGuideLine, trackCurve, pitCurve, pitEntryCurve, pitExitCurve, pitHubCenter, safetyDroneObj, builtCircuitId = null;
  let showcaseRig = null, lobbyAx07Viewer = null, showroomBackdropTex = null, showroomBackdropPlane = null, showroomOuterArc = null, showroomPulseRing = null, showroomPulseMat = null;
  const craftMeshes = new Map();
  const pitBayRigs = new Map();
  const camCurrentPos = new THREE.Vector3(0, 65, 95);
  const camCurrentLook = new THREE.Vector3(-42, 18, 65);
  const tmpVec = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);

  function buildConfig2Craft3D(cfg, isShowcase = false) {
    if (window.AF1Craft3D && typeof window.AF1Craft3D.buildConfig2Craft3D === 'function') {
      return window.AF1Craft3D.buildConfig2Craft3D(cfg, isShowcase);
    }
    throw new Error('[AF1Game] 缺少共享 3D 模型脚本 af1-craft-3d.js，请先于 af1-game.js 引入。');
  }

  // 极简建筑模型风城市地标剪影（置于赛道内环中心与直道近景两侧，经理视角与比赛视角均清晰可见）
  let trackFloorGrid = null;
  let sceneHemiLight = null;
  let sceneKeyLight = null;
  let sceneFillLight = null;
  let sceneRimLight = null;

  function getActiveMapConfig(circuitId) {
    return (window.AF1AssetEngine && typeof window.AF1AssetEngine.getMapConfig === 'function')
      ? window.AF1AssetEngine.getMapConfig(circuitId)
      : null;
  }

  function hasExternalMapConfigured(circuitId) {
    const cfg = getActiveMapConfig(circuitId);
    return !!(cfg && Array.isArray(cfg.urls) && cfg.urls.length > 0);
  }

  function applyRaceAtmosphere() {
    if (!scene || !camera) return;
    const circuit = getCurrentCircuit();
    const cfg = (state.viewMode !== 'lobby' && circuit) ? getActiveMapConfig(circuit.id) : null;
    const hasMap = !!(cfg && Array.isArray(cfg.urls) && cfg.urls.length > 0);
    const isWhiteClay = !!(hasMap && cfg.style === 'architectural-white');
    const cachedMap = (hasMap && window.AF1AssetEngine) ? window.AF1AssetEngine.getCachedMap(circuit.id) : null;
    if (hasMap) {
      const skyHex = cfg.skyColor || '#C8D0DC';
      scene.background = new THREE.Color(skyHex);
      scene.fog = new THREE.Fog(skyHex, cfg.fogNear || 980, cfg.fogFar || 2800);
      const targetFar = cfg.cameraFar || 4200;
      if (camera.far !== targetFar) { camera.far = targetFar; camera.updateProjectionMatrix(); }
      if (trackFloorGrid) trackFloorGrid.visible = !(cfg.hideFloorGrid !== false && cachedMap);
    } else {
      scene.background = new THREE.Color(0xFFFFFF);
      scene.fog = new THREE.Fog(0xFFFFFF, 580, 1250);
      if (camera.far !== 1900) { camera.far = 1900; camera.updateProjectionMatrix(); }
      if (trackFloorGrid) trackFloorGrid.visible = true;
    }

    // 针对纯白哑光建筑模型切换棚拍级柔光与实时投影，还原立体体块与地面阴影
    if (sceneHemiLight && sceneKeyLight && sceneFillLight && sceneRimLight) {
      if (isWhiteClay) {
        sceneHemiLight.color.setHex(0xF8FAFC);
        sceneHemiLight.groundColor.setHex(0x7A8494);
        sceneHemiLight.intensity = 0.44;
        sceneKeyLight.color.setHex(0xFFFDF8);
        sceneKeyLight.intensity = 0.96;
        sceneKeyLight.position.set(-220, 300, 180);
        sceneKeyLight.castShadow = true;
        sceneFillLight.intensity = 0.14;
        sceneRimLight.intensity = 0.10;
        if (renderer) renderer.toneMappingExposure = 0.96;
      } else {
        sceneHemiLight.color.setHex(0xFFFFFF);
        sceneHemiLight.groundColor.setHex(0xCBD5E1);
        sceneHemiLight.intensity = 1.12;
        sceneKeyLight.color.setHex(0xFFFDF5);
        sceneKeyLight.intensity = 1.05;
        sceneKeyLight.position.set(75, 145, 95);
        sceneKeyLight.castShadow = false;
        sceneFillLight.intensity = 0.58;
        sceneRimLight.intensity = 0.45;
        if (renderer) renderer.toneMappingExposure = 1.0;
      }
    }
  }

  function attachExternalCircuitMap(circuitId, grp, fallbackGrp) {
    if (!window.AF1AssetEngine || !hasExternalMapConfigured(circuitId)) return false;
    const cached = window.AF1AssetEngine.getCachedMap(circuitId);
    if (cached) {
      if (fallbackGrp) fallbackGrp.visible = false;
      if (!grp.children.includes(cached)) grp.add(cached);
      applyRaceAtmosphere();
      return true;
    }
    window.AF1AssetEngine.loadMap(circuitId).then((mapRoot) => {
      if (!mapRoot || builtCircuitId !== circuitId) return;
      if (fallbackGrp) fallbackGrp.visible = false;
      if (!grp.children.includes(mapRoot)) grp.add(mapRoot);
      applyRaceAtmosphere();
    });
    return false;
  }

  function buildCircuitLandmarks(circuitId) {
    const grp = new THREE.Group();
    const fallbackGrp = new THREE.Group();
    grp.add(fallbackGrp);

    // 统一通过 AF1AssetEngine 检查并挂载外部 3D 赛道地图（支持任意在 registry.json 登记的赛道）
    if (attachExternalCircuitMap(circuitId, grp, fallbackGrp)) {
      return grp;
    }

    const bodyMat  = new THREE.MeshStandardMaterial({ color: 0xCBD5E1, roughness: 0.48, metalness: 0.12 });
    const shadeMat = new THREE.MeshStandardMaterial({ color: 0x94A3B8, roughness: 0.42, metalness: 0.18 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0xDBEAFE, roughness: 0.25, metalness: 0.22 });
    const lineMat  = new THREE.LineBasicMaterial({ color: 0x64748B, transparent: true, opacity: 0.55 });

    function addOutlined(mesh, target) {
      const dst = target || fallbackGrp;
      dst.add(mesh);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 24), lineMat);
      edges.position.copy(mesh.position);
      edges.rotation.copy(mesh.rotation);
      edges.scale.copy(mesh.scale);
      dst.add(edges);
      return mesh;
    }

    if (circuitId === 'sz_bay') {
      // 深圳湾：赛道内环核心矗立标志性「春笋」摩天塔 + 滨海斜拉桥双塔 + 天际线群
      const bamboo = new THREE.Mesh(new THREE.ConeGeometry(13, 108, 12), glassMat);
      bamboo.position.set(-18, 54, -42);
      addOutlined(bamboo);

      [
        [-42, 34, -18, 16, 68, 16],
        [  8, 28, -58, 18, 56, 15],
        [-12, 22,  10, 15, 44, 15],
        [ 34, 30, -32, 16, 60, 14]
      ].forEach(([x,y,z,w,h,d]) => {
        const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
        b.position.set(x, y, z);
        addOutlined(b);
      });

      // 深圳湾跨海斜拉桥横跨内环北侧
      const deck = new THREE.Mesh(new THREE.BoxGeometry(156, 2.4, 9), shadeMat);
      deck.position.set(0, 12, -98);
      addOutlined(deck);
      [-38, 38].forEach(px => {
        const tower = new THREE.Mesh(new THREE.CylinderGeometry(1.8, 3.6, 76, 8), shadeMat);
        tower.position.set(px, 38, -98);
        addOutlined(tower);
      });
    } else if (circuitId === 'cq_8d') {
      // 重庆 8D：赛道中央错层山城台地 + 来福士四塔弧帆与高空水晶连廊
      [[-24, 14, -20, 62, 28, 52], [18, 20, -64, 58, 40, 44]].forEach(([x,y,z,w,h,d]) => {
        const tier = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
        tier.position.set(x, y, z);
        addOutlined(tier);
      });
      [-28, -10, 8, 26].forEach(rx => {
        const sail = new THREE.Mesh(new THREE.BoxGeometry(8.5, 86, 12), glassMat);
        sail.position.set(rx, 58, -52);
        addOutlined(sail);
      });
      const skyBridge = new THREE.Mesh(new THREE.BoxGeometry(72, 8.5, 11), shadeMat);
      skyBridge.position.set(-1, 84, -52);
      addOutlined(skyBridge);
    } else if (circuitId === 'sh_bund') {
      // 上海滨江占位地标（外部 3D 地图由上方 attachExternalCircuitMap 统一加载替换）
      const shTower = new THREE.Mesh(new THREE.CylinderGeometry(6.5, 13.5, 118, 10), glassMat);
      shTower.position.set(20, 59, -46);
      addOutlined(shTower, fallbackGrp);

      const swfc = new THREE.Mesh(new THREE.BoxGeometry(17, 100, 17), bodyMat);
      swfc.position.set(46, 50, -18);
      addOutlined(swfc, fallbackGrp);

      const jinmao = new THREE.Mesh(new THREE.CylinderGeometry(5, 12, 88, 8), shadeMat);
      jinmao.position.set(16, 44, -8);
      addOutlined(jinmao, fallbackGrp);

      // 东方明珠塔（标志三球 + 塔尖）
      const pearlMast = new THREE.Mesh(new THREE.CylinderGeometry(1.8, 3.2, 106, 10), shadeMat);
      pearlMast.position.set(-28, 53, -44);
      addOutlined(pearlMast, fallbackGrp);
      [[28, 12.5], [64, 9.2], [88, 5.2]].forEach(([py, pr]) => {
        const orb = new THREE.Mesh(new THREE.SphereGeometry(pr, 18, 14), glassMat);
        orb.position.set(-28, py, -44);
        fallbackGrp.add(orb);
      });
    } else {
      // 珠海金湾：赛道中央「日月贝」双贝壳大剧院 + 海岸风力发电机阵列
      [[-24, 0, -34, 34], [8, 0, -14, 24]].forEach(([sx, sy, sz, rad]) => {
        const shell = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad, 8, 22, 1, false, 0, Math.PI).rotateZ(Math.PI / 2), glassMat);
        shell.position.set(sx, rad * 0.52, sz);
        shell.rotation.y = 0.45;
        addOutlined(shell);
      });
      [[38, -76], [28, -22], [18, 30], [-42, 18]].forEach(([wx, wz]) => {
        const mast = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 2.4, 66, 8), shadeMat);
        mast.position.set(wx, 33, wz);
        addOutlined(mast);
        for (let b = 0; b < 3; b++) {
          const blade = new THREE.Mesh(new THREE.BoxGeometry(1.8, 22, 0.8), bodyMat);
          const ang = (b * Math.PI * 2) / 3;
          blade.position.set(wx + Math.sin(ang) * 10, 66 + Math.cos(ang) * 10, wz + 2);
          blade.rotation.z = -ang;
          addOutlined(blade);
        }
      });
    }
    return grp;
  }

  function rebuildTrackForRound(roundNum) {
    if (mapActive || !circuitDynamicGroup) return;
    const circuit = getCurrentCircuit();
    if (builtCircuitId === circuit.id && trackCurve && pitCurve) return;
    builtCircuitId = circuit.id;
    applyRaceAtmosphere();

    while (circuitDynamicGroup.children.length > 0) {
      circuitDynamicGroup.remove(circuitDynamicGroup.children[0]);
    }
    pitBayRigs.clear();

    const ctrlPoints = circuit.points.map(([x, y, z]) => new THREE.Vector3(
      x * TRACK_XZ_SCALE,
      TRACK_ALT_BASE + (y - 22) * TRACK_Y_SCALE,
      z * TRACK_XZ_SCALE
    ));
    trackCurve = new THREE.CatmullRomCurve3(ctrlPoints, true, 'catmullrom', 0.5);

    circuitDynamicGroup.add(buildCircuitLandmarks(circuit.id));

    const proceduralTrackGroup = new THREE.Group();
    proceduralTrackGroup.name = 'AF1_ProceduralTrack_' + circuit.id;
    circuitDynamicGroup.add(proceduralTrackGroup);

    const TRACK_RADIUS = 15.0 * TRACK_XZ_SCALE; // 33.0：等比例放大 2.2 倍比赛空域管桶
    proceduralTrackGroup.add(new THREE.Mesh(
      new THREE.TubeGeometry(trackCurve, 280, TRACK_RADIUS, 24, true),
      new THREE.MeshPhysicalMaterial({
        color: circuit.glassHex,
        emissive: circuit.railHex,
        emissiveIntensity: 0.08,
        roughness: 0.12,
        metalness: 0.05,
        transparent: true,
        opacity: 0.20,
        side: THREE.DoubleSide,
        depthWrite: false
      })
    ));

    // 4 条纵向虚拟管桶边界光轨
    const railOffsets = [{ r: 1, u: 0 }, { r: -1, u: 0 }, { r: 0, u: 1 }, { r: 0, u: -1 }];
    const railMat = new THREE.MeshBasicMaterial({ color: circuit.railHex, transparent: true, opacity: 0.36 });
    const railSampleCount = 180;
    railOffsets.forEach(off => {
      const pts = [];
      const rVec = new THREE.Vector3();
      for (let s = 0; s < railSampleCount; s++) {
        const u = s / railSampleCount;
        const c = trackCurve.getPointAt(u);
        const t = trackCurve.getTangentAt(u);
        rVec.crossVectors(t, worldUp).normalize();
        pts.push(new THREE.Vector3(
          c.x + rVec.x * off.r * TRACK_RADIUS,
          c.y + off.u * TRACK_RADIUS,
          c.z + rVec.z * off.r * TRACK_RADIUS
        ));
      }
      const railCurve = new THREE.CatmullRomCurve3(pts, true);
      proceduralTrackGroup.add(new THREE.Mesh(new THREE.TubeGeometry(railCurve, 200, 0.52, 6, true), railMat));
    });

    // 极简半透明边界环
    const ribCount = 36;
    const ribGeo = new THREE.TorusGeometry(TRACK_RADIUS + 0.3, 0.34, 8, 32);
    const stdRibMat = new THREE.MeshStandardMaterial({ color: 0x94A3B8, roughness: 0.3, metalness: 0.2, transparent: true, opacity: 0.36 });
    for (let i = 1; i < ribCount; i++) {
      const u = i / ribCount;
      const pt = trackCurve.getPointAt(u);
      const tan = trackCurve.getTangentAt(u);
      const ring = new THREE.Mesh(ribGeo, stdRibMat);
      ring.position.copy(pt);
      ring.lookAt(pt.clone().add(tan));
      proceduralTrackGroup.add(ring);

      if (i % 6 === 0) {
        const pylonH = Math.max(1, pt.y - TRACK_RADIUS);
        const pylon = new THREE.Mesh(
          new THREE.CylinderGeometry(0.45, 0.85, pylonH, 8),
          new THREE.MeshStandardMaterial({ color: 0xCBD5E1, transparent: true, opacity: 0.24 })
        );
        pylon.position.set(pt.x, pylonH * 0.5, pt.z);
        proceduralTrackGroup.add(pylon);
      }
    }

    // 唯一醒目标记：起始/终点黑白方格拱门 (u = 0)
    const sfPt = trackCurve.getPointAt(0);
    const sfTan = trackCurve.getTangentAt(0);
    const sfGroup = new THREE.Group();
    sfGroup.position.copy(sfPt);
    sfGroup.lookAt(sfPt.clone().add(sfTan));

    sfGroup.add(new THREE.Mesh(
      new THREE.TorusGeometry(TRACK_RADIUS + 0.9, 1.35, 10, 36),
      new THREE.MeshStandardMaterial({ color: 0xFACC15, emissive: 0xCA8A04, emissiveIntensity: 0.32, roughness: 0.22 })
    ));
    const checkerSegs = 28;
    const blackMat = new THREE.MeshBasicMaterial({ color: 0x1D1D1F });
    const whiteMat = new THREE.MeshBasicMaterial({ color: 0xFFFFFF });
    for (let c = 0; c < checkerSegs; c++) {
      const ang = (c / checkerSegs) * Math.PI * 2;
      const block = new THREE.Mesh(new THREE.BoxGeometry(3.4, 1.0, 2.0), c % 2 === 0 ? blackMat : whiteMat);
      block.position.set(Math.cos(ang) * (TRACK_RADIUS - 0.3), Math.sin(ang) * (TRACK_RADIUS - 0.3), 0);
      block.rotation.z = ang + Math.PI / 2;
      sfGroup.add(block);
    }

    const sfCanvas = document.createElement('canvas');
    sfCanvas.width = 512; sfCanvas.height = 112;
    const sfCtx = sfCanvas.getContext('2d');
    sfCtx.fillStyle = '#1D1D1F';
    sfCtx.fillRect(0, 0, 512, 112);
    sfCtx.strokeStyle = '#FACC15';
    sfCtx.lineWidth = 10;
    sfCtx.strokeRect(5, 5, 502, 102);
    for (let r = 0; r < 4; r++) {
      for (let col = 0; col < 2; col++) {
        sfCtx.fillStyle = (r + col) % 2 === 0 ? '#FFFFFF' : '#1D1D1F';
        sfCtx.fillRect(14 + col * 20, 16 + r * 20, 20, 20);
        sfCtx.fillRect(458 + col * 20, 16 + r * 20, 20, 20);
      }
    }
    sfCtx.fillStyle = '#FACC15';
    sfCtx.font = 'bold 38px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    sfCtx.textAlign = 'center';
    sfCtx.textBaseline = 'middle';
    sfCtx.fillText(`起始/终点 · ${circuit.name}`, 256, 58);

    const sfSign = new THREE.Mesh(
      new THREE.PlaneGeometry(42.0, 9.0),
      new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(sfCanvas), side: THREE.DoubleSide })
    );
    sfSign.position.set(0, TRACK_RADIUS + 7.2, 0);
    sfGroup.add(sfSign);
    circuitDynamicGroup.add(sfGroup);

    // =========================================================================
    // AF1 立体环形维修通道体系（黄隧道进入 -> 环形12队正方体维修站 -> 蓝圈下潜单向离开隧道）
    // =========================================================================
    const pEntry = trackCurve.getPointAt(0.84);
    const pExit  = trackCurve.getPointAt(0.03);
    const pMid   = trackCurve.getPointAt(0.935);
    const midTan = trackCurve.getTangentAt(0.935);
    const inwardDir = new THREE.Vector3().crossVectors(midTan, worldUp);
    inwardDir.y = 0;
    if (inwardDir.lengthSq() < 1e-4) inwardDir.set(1, 0, 0);
    inwardDir.normalize();

    const hubFwd = new THREE.Vector3(midTan.x, 0, midTan.z);
    if (hubFwd.lengthSq() < 1e-4) hubFwd.set(0, 0, 1);
    hubFwd.normalize();
    const hubOut = inwardDir.clone().negate();

    const S = TRACK_XZ_SCALE; // 2.2 倍等比例放大
    const hubY = TRACK_ALT_BASE - 4.0; // 118.0：与升高后的主赛道匹配的高空立体维修枢纽
    const landingRingRadius = 24.5 * S; // 53.9
    const bayRingRadius = 17.5 * S;     // 38.5
    const exitFunnelRadius = 8.4 * S;   // 18.48
    pitHubCenter = new THREE.Vector3(pMid.x + inwardDir.x * (58 * S), hubY, pMid.z + inwardDir.z * (58 * S));

    // 1. 黄色半透明玻璃「维修进入赛道」（主赛道 u=0.84 -> S弯切入 -> 黄色环形可降落范围）
    const entryTan0 = trackCurve.getTangentAt(0.84).clone();
    const entryIn0 = new THREE.Vector3().crossVectors(entryTan0, worldUp).normalize();
    const entryP1 = pEntry.clone().addScaledVector(entryIn0, 18 * S).addScaledVector(entryTan0, 10 * S);
    entryP1.y = Math.max(hubY + 7.5, pEntry.y - 2.5);
    const entryP2 = pitHubCenter.clone().addScaledVector(hubOut, landingRingRadius + 16 * S).addScaledVector(hubFwd, -18 * S);
    entryP2.y = hubY + 9.5;
    const entryP3 = pitHubCenter.clone().addScaledVector(hubOut, landingRingRadius + 5 * S).addScaledVector(hubFwd, -6 * S);
    entryP3.y = hubY + 7.5;
    const entryArrival = pitHubCenter.clone().addScaledVector(hubOut, landingRingRadius - 3.0);
    entryArrival.y = hubY + 6.0;

    pitEntryCurve = new THREE.CatmullRomCurve3([pEntry.clone(), entryP1, entryP2, entryP3, entryArrival]);
    pitCurve = pitEntryCurve;

    const yellowGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0xFEF08A,
      emissive: 0xEAB308,
      emissiveIntensity: 0.20,
      roughness: 0.08,
      metalness: 0.05,
      transparent: true,
      opacity: 0.30,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    const yellowTubeR = 5.4 * S; // 11.88
    proceduralTrackGroup.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitEntryCurve, 64, yellowTubeR, 16, false),
      yellowGlassMat
    ));
    proceduralTrackGroup.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitEntryCurve, 64, 0.62, 8, false),
      new THREE.MeshBasicMaterial({ color: 0xFACC15, transparent: true, opacity: 0.72 })
    ));
    // 黄色隧道分段结构环（强化半透明玻璃管立体感与方向辨识）
    const yellowRibMat = new THREE.MeshBasicMaterial({ color: 0xFDE047, transparent: true, opacity: 0.55, side: THREE.DoubleSide });
    [0.12, 0.32, 0.54, 0.76, 0.96].forEach(u => {
      const rp = pitEntryCurve.getPointAt(u);
      const rt = pitEntryCurve.getTangentAt(u);
      const rib = new THREE.Mesh(new THREE.TorusGeometry(yellowTubeR + 0.2, 0.36, 8, 28), yellowRibMat);
      rib.position.copy(rp);
      rib.lookAt(rp.clone().add(rt));
      proceduralTrackGroup.add(rib);
    });

    // 2. 黄色可降落范围外环 + 环形平台基底 + 中心蓝色虚线圈（维修离开赛道入口）
    const pitPlazaGroup = new THREE.Group();
    pitPlazaGroup.position.copy(pitHubCenter);

    // 环形悬浮基座（中空环形，为正中心蓝色下潜通道让出立体开口）
    const plazaDeck = new THREE.Mesh(
      new THREE.RingGeometry(exitFunnelRadius + 0.8, landingRingRadius + 2.4, 56).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xF8FAFC, roughness: 0.42, metalness: 0.12, side: THREE.DoubleSide })
    );
    plazaDeck.position.y = -0.3;
    pitPlazaGroup.add(plazaDeck);

    // 黄色外圈（可降落范围边界）
    const yellowLandingRing = new THREE.Mesh(
      new THREE.RingGeometry(landingRingRadius - 1.3, landingRingRadius + 1.3, 64).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xFACC15, transparent: true, opacity: 0.92, side: THREE.DoubleSide })
    );
    yellowLandingRing.position.y = 0.25;
    pitPlazaGroup.add(yellowLandingRing);

    const yellowGlassWall = new THREE.Mesh(
      new THREE.CylinderGeometry(landingRingRadius + 1.2, landingRingRadius + 1.2, 11.4, 56, 1, true),
      new THREE.MeshPhysicalMaterial({ color: 0xFEF08A, emissive: 0xEAB308, emissiveIntensity: 0.12, roughness: 0.1, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    yellowGlassWall.position.y = 5.7;
    pitPlazaGroup.add(yellowGlassWall);

    // 中心蓝色虚线圈（维修完成后获得官方放飞许可方可进入的离开赛道入口）
    const blueDashMat = new THREE.MeshBasicMaterial({ color: 0x0EA5E9, transparent: true, opacity: 0.95, side: THREE.DoubleSide });
    const dashCount = 16;
    const dashArc = (Math.PI * 2) / dashCount;
    for (let d = 0; d < dashCount; d++) {
      const dashSeg = new THREE.Mesh(
        new THREE.RingGeometry(exitFunnelRadius - 0.95, exitFunnelRadius + 0.95, 8, 1, d * dashArc, dashArc * 0.56).rotateX(-Math.PI / 2),
        blueDashMat
      );
      dashSeg.position.y = 0.45;
      pitPlazaGroup.add(dashSeg);
    }
    const blueFunnelRim = new THREE.Mesh(
      new THREE.TorusGeometry(exitFunnelRadius, 0.55, 10, 48).rotateX(Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x38BDF8, transparent: true, opacity: 0.78 })
    );
    blueFunnelRim.position.y = 0.4;
    pitPlazaGroup.add(blueFunnelRim);

    // 蓝色下潜入口竖井玻璃壁
    const blueTubeR = 3.85 * S; // 8.47（相对 1.94 单位翼展的飞行器为清晰的单机通道）
    const blueShaftWall = new THREE.Mesh(
      new THREE.CylinderGeometry(exitFunnelRadius - 0.9, blueTubeR + 0.4, 18.0, 32, 1, true),
      new THREE.MeshPhysicalMaterial({ color: 0x7DD3FC, emissive: 0x0284C7, emissiveIntensity: 0.24, roughness: 0.08, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false })
    );
    blueShaftWall.position.y = -9.0;
    pitPlazaGroup.add(blueShaftWall);

    proceduralTrackGroup.add(pitPlazaGroup);

    // 3. 蓝色半透明玻璃「维修离开赛道」（单向单机通道：从中心蓝圈垂直下潜 -> 底层U弯 -> 向上加速汇入主赛道 u=0.03）
    const exitStart = pitHubCenter.clone().add(new THREE.Vector3(0, 2.0, 0));
    const exitDrop1 = pitHubCenter.clone().add(new THREE.Vector3(0, -21.0, 0)).addScaledVector(hubFwd, 4.5 * S);
    const exitBottom = pitHubCenter.clone().addScaledVector(hubFwd, 24 * S).addScaledVector(inwardDir, 6 * S);
    exitBottom.y = Math.max(82.0, hubY - 26.0);
    const exitClimb1 = pitHubCenter.clone().addScaledVector(hubFwd, 46 * S).addScaledVector(hubOut, 20 * S);
    exitClimb1.y = Math.max(92.0, (exitBottom.y + pExit.y) * 0.5);
    const exitTanEnd = trackCurve.getTangentAt(0.03).clone();
    const exitApproach = pExit.clone().addScaledVector(exitTanEnd, -22 * S).addScaledVector(inwardDir, 12 * S);
    exitApproach.y = Math.max(102.0, pExit.y - 7.0);

    pitExitCurve = new THREE.CatmullRomCurve3([exitStart, exitDrop1, exitBottom, exitClimb1, exitApproach, pExit.clone()]);

    const blueGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0x7DD3FC,
      emissive: 0x0284C7,
      emissiveIntensity: 0.26,
      roughness: 0.08,
      metalness: 0.06,
      transparent: true,
      opacity: 0.30,
      side: THREE.DoubleSide,
      depthWrite: false
    });
    proceduralTrackGroup.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitExitCurve, 72, blueTubeR, 16, false),
      blueGlassMat
    ));
    proceduralTrackGroup.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitExitCurve, 72, 0.55, 8, false),
      new THREE.MeshBasicMaterial({ color: 0x38BDF8, transparent: true, opacity: 0.80 })
    ));
    const blueRibMat = new THREE.MeshBasicMaterial({ color: 0x38BDF8, transparent: true, opacity: 0.62, side: THREE.DoubleSide });
    [0.14, 0.32, 0.52, 0.72, 0.90].forEach(u => {
      const rp = pitExitCurve.getPointAt(u);
      const rt = pitExitCurve.getTangentAt(u);
      const rib = new THREE.Mesh(new THREE.TorusGeometry(blueTubeR + 0.2, 0.32, 8, 24), blueRibMat);
      rib.position.copy(rp);
      rib.lookAt(rp.clone().add(rt));
      proceduralTrackGroup.add(rib);
    });

    // 预约/进站动态引导光带（同时高亮黄进+蓝出路径）
    pitGuideLine = new THREE.Group();
    pitGuideLine.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitEntryCurve, 64, 1.35, 8, false),
      new THREE.MeshBasicMaterial({ color: 0xFACC15, transparent: true, opacity: 0.92 })
    ));
    pitGuideLine.add(new THREE.Mesh(
      new THREE.TubeGeometry(pitExitCurve, 64, 1.25, 8, false),
      new THREE.MeshBasicMaterial({ color: 0x0EA5E9, transparent: true, opacity: 0.92 })
    ));
    pitGuideLine.visible = false;
    circuitDynamicGroup.add(pitGuideLine);

    // 4. 呈圆环均匀排列的 12 支战队正方体维修站（边长 10.5，约为飞行器翼展的 5.4 倍，起降充裕合理）
    const cubeSize = 10.5;
    PILOT_ROSTER.forEach((cfg, idx) => {
      const angle = (idx / PILOT_ROSTER.length) * Math.PI * 2;
      const radial = hubOut.clone().multiplyScalar(Math.cos(angle)).addScaledVector(hubFwd, Math.sin(angle));
      const bayCenterPos = pitHubCenter.clone().addScaledVector(radial, bayRingRadius);
      const bayTopPos = new THREE.Vector3(bayCenterPos.x, hubY + cubeSize + 0.95, bayCenterPos.z);

      const bay = new THREE.Group();
      bay.position.set(bayCenterPos.x, hubY, bayCenterPos.z);
      bay.lookAt(pitHubCenter.x, hubY, pitHubCenter.z);

      // 正方体维修站主体（绿色主基调，玩家战队带金色高亮描边）
      const cubeMat = new THREE.MeshStandardMaterial({
        color: cfg.isPlayer ? 0x16A34A : 0x22C55E,
        emissive: cfg.isPlayer ? 0x15803D : 0x166534,
        emissiveIntensity: cfg.isPlayer ? 0.35 : 0.18,
        roughness: 0.28,
        metalness: 0.14
      });
      const cubeMesh = new THREE.Mesh(new THREE.BoxGeometry(cubeSize, cubeSize, cubeSize), cubeMat);
      cubeMesh.position.y = cubeSize * 0.5;
      bay.add(cubeMesh);

      // 战队识别色腰线环
      const teamStripeMat = new THREE.MeshStandardMaterial({
        color: cfg.hex,
        emissive: cfg.hex,
        emissiveIntensity: cfg.isPlayer ? 0.6 : 0.28,
        roughness: 0.2
      });
      const teamStripe = new THREE.Mesh(new THREE.BoxGeometry(cubeSize + 0.35, 1.15, cubeSize + 0.35), teamStripeMat);
      teamStripe.position.y = cubeSize - 1.15;
      bay.add(teamStripe);

      // 正方体顶面起降停机坪光环（内径 2.8 / 外径 3.8，精准容纳翼展 1.94 的载人 eVTOL）
      const padMat = new THREE.MeshBasicMaterial({
        color: cfg.isPlayer ? 0xFACC15 : 0xECFDF5,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: cfg.isPlayer ? 0.95 : 0.65
      });
      const padRing = new THREE.Mesh(new THREE.RingGeometry(2.8, 3.8, 28).rotateX(-Math.PI / 2), padMat);
      padRing.position.y = cubeSize + 0.12;
      bay.add(padRing);

      // 维修/等待放飞脉冲能量光环
      const swapRingMat = new THREE.MeshBasicMaterial({
        color: cfg.isPlayer ? 0xFACC15 : 0x38BDF8,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.0
      });
      const swapRing = new THREE.Mesh(new THREE.RingGeometry(3.8, 4.9, 32).rotateX(-Math.PI / 2), swapRingMat);
      swapRing.position.y = cubeSize + 1.8;
      swapRing.visible = false;
      bay.add(swapRing);

      const bayRigObj = {
        cubeMesh,
        cubeMat,
        teamStripe,
        padRing,
        swapRing,
        swapRingMat,
        padMat,
        signMesh: null,
        basePadOpacity: cfg.isPlayer ? 0.95 : 0.65,
        baseEmissiveIntensity: cfg.isPlayer ? 0.35 : 0.18,
        bayCenterPos,
        bayTopPos,
        cubeSize,
        bayGroup: bay,
        distantModel: null,
        approachCurve: null,
        clearCurve: null,
        deckLocalY: cubeSize,
        bay07: null,
        angle
      };
      pitBayRigs.set(cfg.id, bayRigObj);

      if (cfg.isPlayer) {
        const pCan = document.createElement('canvas');
        pCan.width = 256; pCan.height = 64;
        const pCtx = pCan.getContext('2d');
        pCtx.fillStyle = '#FACC15';
        pCtx.fillRect(0, 0, 256, 64);
        pCtx.strokeStyle = '#14532D';
        pCtx.lineWidth = 6;
        pCtx.strokeRect(3, 3, 250, 58);
        pCtx.fillStyle = '#1D1D1F';
        pCtx.font = 'bold 28px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
        pCtx.textAlign = 'center';
        pCtx.textBaseline = 'middle';
        pCtx.fillText('★ zava 维修站', 128, 34);
        const signMesh = new THREE.Mesh(
          new THREE.PlaneGeometry(14.0, 3.5),
          new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(pCan), side: THREE.DoubleSide })
        );
        signMesh.position.set(0, cubeSize + 5.8, 0);
        bay.add(signMesh);
        bayRigObj.signMesh = signMesh;
      }
      circuitDynamicGroup.add(bay);
      // 全站接入 CDO 轻量化远景维修站（AF1-Bay07-Distant.glb），玩家站位叠加高精度 Bay 07 供英雄画面实时切换
      attachDistantBayToRig(bay, bayRigObj, cfg, circuit.id);
      if (cfg.isPlayer) {
        attachBay07ToRig(bay, bayRigObj, cfg, circuit.id);
      }
    });

    // 异步接入 CDO Open Circuit 04 高精度赛道模型与等距进站/单弧离站路径（保留既有城市背景，不引入未成熟背景地图）
    const expectedCircuitId = circuit.id;
    loadOpenTrackBundle(expectedCircuitId).then((bundle) => {
      if (!bundle || !bundle.glb || !bundle.data || builtCircuitId !== expectedCircuitId || !circuitDynamicGroup) return;
      const trackModel = bundle.glb.clone(true);
      trackModel.name = 'AF1_OpenCircuit04_' + expectedCircuitId;
      trackModel.traverse((o) => {
        if (o && o.isMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.color && o.material) {
          o.material.vertexColors = true;
        }
      });
      proceduralTrackGroup.visible = false;
      circuitDynamicGroup.add(trackModel);

      const d = bundle.data;
      if (d.routes && Array.isArray(d.routes.main) && d.routes.main.length > 4) {
        const rawMain = d.routes.main;
        const mainPts = (rawMain.length > 2 ? rawMain.slice(0, -1) : rawMain).map((p) => new THREE.Vector3(p[0], p[1], p[2]));
        trackCurve = new THREE.CatmullRomCurve3(mainPts, true);
        const newSfPt = trackCurve.getPointAt(0);
        const newSfTan = trackCurve.getTangentAt(0);
        sfGroup.position.copy(newSfPt);
        sfGroup.lookAt(newSfPt.clone().add(newSfTan));
      }
      if (Array.isArray(d.hub) && d.hub.length >= 3) {
        pitHubCenter = new THREE.Vector3(d.hub[0], d.hub[1], d.hub[2]);
      }
      if (d.routes && Array.isArray(d.routes.entry) && d.routes.entry.length >= 2) {
        pitEntryCurve = new THREE.CatmullRomCurve3(d.routes.entry.map((p) => new THREE.Vector3(p[0], p[1], p[2])), false);
        pitCurve = pitEntryCurve;
      }
      if (d.routes && Array.isArray(d.routes.exit) && d.routes.exit.length >= 2) {
        pitExitCurve = new THREE.CatmullRomCurve3(d.routes.exit.map((p) => new THREE.Vector3(p[0], p[1], p[2])), false);
      }
      if (pitGuideLine && pitEntryCurve && pitExitCurve) {
        while (pitGuideLine.children.length > 0) {
          pitGuideLine.remove(pitGuideLine.children[0]);
        }
        pitGuideLine.add(new THREE.Mesh(
          new THREE.TubeGeometry(pitEntryCurve, 96, 1.35, 8, false),
          new THREE.MeshBasicMaterial({ color: 0xFACC15, transparent: true, opacity: 0.92 })
        ));
        pitGuideLine.add(new THREE.Mesh(
          new THREE.TubeGeometry(pitExitCurve, 96, 1.25, 8, false),
          new THREE.MeshBasicMaterial({ color: 0x0EA5E9, transparent: true, opacity: 0.92 })
        ));
      }
      if (Array.isArray(d.bays) && d.bays.length >= PILOT_ROSTER.length) {
        PILOT_ROSTER.forEach((cfg, idx) => {
          const bData = d.bays[idx];
          const bayRig = pitBayRigs.get(cfg.id);
          if (!bData || !bayRig || !bayRig.bayGroup) return;
          const bx = bData.position[0], by = bData.position[1], bz = bData.position[2];
          bayRig.bayGroup.position.set(bx, by, bz);
          bayRig.bayGroup.lookAt(pitHubCenter.x, pitHubCenter.y, pitHubCenter.z);
          bayRig.bayGroup.updateWorldMatrix(true, true);
          bayRig.bayCenterPos.set(bx, by, bz);
          if (Array.isArray(bData.approach) && bData.approach.length >= 2) {
            bayRig.approachCurve = new THREE.CatmullRomCurve3(bData.approach.map((p) => new THREE.Vector3(p[0], p[1], p[2])), false);
          }
          if (Array.isArray(bData.clear) && bData.clear.length >= 2) {
            bayRig.clearCurve = new THREE.CatmullRomCurve3(bData.clear.map((p) => new THREE.Vector3(p[0], p[1], p[2])), false);
          }
          const anchorOwner = (bayRig.bay07 && bayRig.bay07.model) || bayRig.distantModel;
          const anchor = anchorOwner ? anchorOwner.getObjectByName('LANDING_ANCHOR') : null;
          if (anchor) {
            const up = new THREE.Vector3(0, 1, 0).transformDirection(anchor.matrixWorld);
            const deck = anchor.getWorldPosition(new THREE.Vector3());
            bayRig.bayTopPos.copy(deck.clone().addScaledVector(up, CRAFT_GEAR_OFFSET));
            bayRig.deckWorldPos = deck;
          } else {
            bayRig.bayTopPos.set(bx, by + 2.75 + CRAFT_GEAR_OFFSET, bz);
          }
        });
      }
    });
  }

  function initThreeWorld() {
    const canvas = $('af1GameCanvas');
    const wrap = $('af1GameCanvasWrap');
    if (!canvas || !wrap || typeof THREE === 'undefined') return;

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0xFFFFFF);
    scene.fog = new THREE.Fog(0xFFFFFF, 580, 1250);

    camera = new THREE.PerspectiveCamera(45, Math.max(1, wrap.clientWidth) / Math.max(1, wrap.clientHeight), 0.5, 1900);

    renderer = new THREE.WebGLRenderer({ canvas, antialias: !AF1Graphics.limited(), alpha: false });
    renderer.setPixelRatio(quality.ratio());
    renderer.setSize(wrap.clientWidth, wrap.clientHeight, false);
    renderer.shadowMap.enabled = !AF1Graphics.light();
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (THREE.sRGBEncoding) renderer.outputEncoding = THREE.sRGBEncoding;
    if (THREE.ACESFilmicToneMapping) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;
    }

    sceneHemiLight = new THREE.HemisphereLight(0xFFFFFF, 0xCBD5E1, 1.12);
    scene.add(sceneHemiLight);
    sceneKeyLight = new THREE.DirectionalLight(0xFFFDF5, 1.05);
    sceneKeyLight.position.set(75, 145, 95);
    sceneKeyLight.castShadow = false;
    sceneKeyLight.shadow.mapSize.set(2048, 2048);
    sceneKeyLight.shadow.camera.left = -380;
    sceneKeyLight.shadow.camera.right = 380;
    sceneKeyLight.shadow.camera.top = 380;
    sceneKeyLight.shadow.camera.bottom = -380;
    sceneKeyLight.shadow.camera.near = 40;
    sceneKeyLight.shadow.camera.far = 1000;
    sceneKeyLight.shadow.bias = -0.0004;
    if ('normalBias' in sceneKeyLight.shadow) sceneKeyLight.shadow.normalBias = 0.12;
    scene.add(sceneKeyLight);
    sceneFillLight = new THREE.DirectionalLight(0xE0F2FE, 0.58);
    sceneFillLight.position.set(-95, 70, 60);
    scene.add(sceneFillLight);
    sceneRimLight = new THREE.DirectionalLight(0xE2E8F0, 0.45);
    sceneRimLight.position.set(-40, 90, -110);
    scene.add(sceneRimLight);

    // GROUP A: 非比赛态 3D 亮黄透明流光圆形展台（借鉴 F1 经理斜切流动光带 + 双层发光圆台）
    showroomGroup = new THREE.Group();

    // 1) 展台背景保持纯白，仅保留飞行器与底部辐射光环
    showroomBackdropTex = null;
    showroomBackdropPlane = null;

    // 2) 底部柔和亮黄径向透明光晕地面（模拟展台柔光反射）
    const glowCan = document.createElement('canvas');
    glowCan.width = 256; glowCan.height = 256;
    const gCtx = glowCan.getContext('2d');
    const rGrad = gCtx.createRadialGradient(128, 128, 12, 128, 128, 124);
    rGrad.addColorStop(0.0, 'rgba(148, 163, 184, 0.24)');
    rGrad.addColorStop(0.45, 'rgba(203, 213, 225, 0.16)');
    rGrad.addColorStop(0.75, 'rgba(226, 232, 240, 0.08)');
    rGrad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    gCtx.fillStyle = rGrad;
    gCtx.fillRect(0, 0, 256, 256);

    const glowFloor = new THREE.Mesh(
      new THREE.CircleGeometry(6.8, 56).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(glowCan), transparent: true, depthWrite: false })
    );
    glowFloor.position.y = -1.24;
    showroomGroup.add(glowFloor);

    // 3) 高透明玻璃感圆形底座 + 双层发光亮黄霓虹环 + 慢速旋转分段外环 + 动态呼吸扩散环
    const glassDeck = new THREE.Mesh(
      new THREE.CylinderGeometry(3.45, 3.65, 0.16, 56),
      new THREE.MeshPhysicalMaterial({ color: 0xF1F5F9, roughness: 0.14, metalness: 0.06, transparent: true, opacity: 0.55 })
    );
    glassDeck.position.y = -1.16;
    showroomGroup.add(glassDeck);

    const innerNeonRing = new THREE.Mesh(
      new THREE.RingGeometry(3.32, 3.56, 64).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xCBD5E1, side: THREE.DoubleSide, transparent: true, opacity: 0.92 })
    );
    innerNeonRing.position.y = -1.06;
    showroomGroup.add(innerNeonRing);



    // 持续向外扩散淡出的透明亮黄脉冲波纹环
    showroomPulseMat = new THREE.MeshBasicMaterial({ color: 0xCBD5E1, side: THREE.DoubleSide, transparent: true, opacity: 0.50, depthWrite: false });
    showroomPulseRing = new THREE.Mesh(
      new THREE.RingGeometry(3.45, 3.62, 56).rotateX(-Math.PI / 2),
      showroomPulseMat
    );
    showroomPulseRing.position.y = -1.12;
    showroomGroup.add(showroomPulseRing);

    showcaseRig = buildConfig2Craft3D({ hex: 0xFACC15, isPlayer: true }, true);
    showcaseRig.plumeCone.visible = false;
    showcaseRig.root.position.set(0, 0.35, 0);
    showcaseRig.root.scale.setScalar(1.22);
    showroomGroup.add(showcaseRig.root);
    scene.add(showroomGroup);

    // GROUP B: 动态多站 3D 透明玻璃管桶赛道容器（支持按分站轮换 4 条立体赛道）
    trackGroup = new THREE.Group();
    trackFloorGrid = new THREE.GridHelper(680, 52, 0xCBD5E1, 0xF1F5F9);
    trackFloorGrid.position.y = 0;
    trackGroup.add(trackFloorGrid);

    circuitDynamicGroup = new THREE.Group();
    trackGroup.add(circuitDynamicGroup);
    rebuildTrackForRound(state.round);

    safetyDroneObj = new THREE.Group();
    safetyDroneObj.add(new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.9, 2.2), new THREE.MeshStandardMaterial({ color: 0xFACC15 })));
    const scLight = new THREE.Mesh(new THREE.SphereGeometry(0.45, 10, 10), new THREE.MeshBasicMaterial({ color: 0xEF4444 }));
    scLight.position.y = 0.7;
    safetyDroneObj.add(scLight);
    safetyDroneObj.scale.setScalar(0.55);
    safetyDroneObj.visible = false;
    trackGroup.add(safetyDroneObj);

    // 3D 天气粒子特效层（低空急雨雨丝 / 高空阵风风切变流线）
    weatherFxGroup = new THREE.Group();
    const rainPos = [];
    for (let i = 0; i < 240; i++) {
      const rx = (Math.random() - 0.5) * 260;
      const ry = Math.random() * 110;
      const rz = (Math.random() - 0.5) * 260;
      rainPos.push(rx, ry, rz, rx - 0.8, ry - 4.8, rz);
    }
    const rainGeo = new THREE.BufferGeometry();
    rainGeo.setAttribute('position', new THREE.Float32BufferAttribute(rainPos, 3));
    rainLines = new THREE.LineSegments(rainGeo, new THREE.LineBasicMaterial({ color: 0x64748B, transparent: true, opacity: 0.45 }));
    rainLines.visible = false;
    weatherFxGroup.add(rainLines);

    const windPos = [];
    for (let i = 0; i < 120; i++) {
      const wx = (Math.random() - 0.5) * 260;
      const wy = 12 + Math.random() * 75;
      const wz = (Math.random() - 0.5) * 260;
      windPos.push(wx, wy, wz, wx + 12, wy, wz + 4);
    }
    const windGeo = new THREE.BufferGeometry();
    windGeo.setAttribute('position', new THREE.Float32BufferAttribute(windPos, 3));
    windLines = new THREE.LineSegments(windGeo, new THREE.LineBasicMaterial({ color: 0x0EA5E9, transparent: true, opacity: 0.42 }));
    windLines.visible = false;
    weatherFxGroup.add(windLines);
    trackGroup.add(weatherFxGroup);

    craftMeshes.clear();
    const aiSkins = ['Ion', 'Dive', 'Arctic'];
    PILOT_ROSTER.forEach((cfg, idx) => {
      const rig = buildConfig2Craft3D(cfg, false);
      rig.root.scale.setScalar(CRAFT_WORLD_SCALE);
      rig.legacyVisualNodes = rig.model.children.filter(ch =>
        ch !== rig.plumeCone && ch !== rig.slipstreamGroup && ch !== rig.downwashGroup
      );
      craftMeshes.set(cfg.id, rig);
      trackGroup.add(rig.root);
      const skin = cfg.isPlayer ? getLiveryDef(state.activeLivery).id : aiSkins[idx % aiSkins.length];
      attachRaceLodToRig(cfg, rig, skin);
    });
    if (window.AF1AutoLOD && typeof window.AF1AutoLOD.preloadRacePack === 'function') {
      window.AF1AutoLOD.preloadRacePack(AF1Graphics.light() ? null : getLiveryDef(state.activeLivery).id);
    }

    trackGroup.visible = false;
    scene.add(trackGroup);
    // 后台预加载资产注册表与当前赛道外部 3D 地图，进入比赛时直接呈现
    if (window.AF1AssetEngine) {
      window.AF1AssetEngine.loadRegistry().then(() => {
        const cur = getCurrentCircuit();
        if (cur && hasExternalMapConfigured(cur.id)) window.AF1AssetEngine.loadMap(cur.id);
        if (AF1Graphics.light()) return;
        if (hasExternalMapConfigured('sh_bund')) window.AF1AssetEngine.loadMap('sh_bund');
        if (hasExternalMapConfigured('sz_bay')) window.AF1AssetEngine.loadMap('sz_bay');
      });
    }
  }

  function attachRaceLodToRig(cfg, rig, skinId) {
    if (!rig || !window.AF1AutoLOD || typeof window.AF1AutoLOD.spawnRaceCraft !== 'function') return;
    const resolvedSkin = window.AF1AutoLOD.resolveSkin(skinId);
    if (rig.lodSkin === resolvedSkin && (rig.lodCtrl || rig.lodLoading)) return;
    rig.lodSkin = resolvedSkin;
    rig.lodLoading = true;
    const reqSeq = (rig.lodSeq = (rig.lodSeq || 0) + 1);
    window.AF1AutoLOD.spawnRaceCraft({
      skin: resolvedSkin,
      focus: Boolean(cfg && cfg.isPlayer) && !AF1Graphics.light(),
      forwardZ: true,
      fadeSeconds: 0.25
    }).then((lodCtrl) => {
      if (rig.lodSeq !== reqSeq) {
        lodCtrl.dispose();
        return;
      }
      rig.lodLoading = false;
      if (rig.lodCtrl) {
        rig.lodCtrl.dispose();
        rig.lodCtrl = null;
      }
      if (Array.isArray(rig.legacyVisualNodes)) {
        rig.legacyVisualNodes.forEach((n) => { n.visible = false; });
      }
      rig.model.add(lodCtrl.root);
      rig.lodCtrl = lodCtrl;
    }).catch((err) => {
      if (rig.lodSeq === reqSeq) rig.lodLoading = false;
      console.warn('[AF1Game] 加载比赛简化 LOD 模型失败，沿用默认赛机模型：', err);
    });
  }

  function getPlayerCraftVisual() {
    let eq = Object.assign({}, (state.craftLoadout && state.craftLoadout.equipped) || {});
    if (!isMounted) {
      try {
        const raw = readRawSave();
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.craftLoadout && parsed.craftLoadout.equipped) {
            eq = Object.assign(eq, parsed.craftLoadout.equipped);
          }
        }
      } catch (e) {}
    }
    const norm = normalizeEquipped(eq);
    const fDef = getPartDef(norm.body);
    const rDef = getPartDef(norm.rotor);
    return {
      body: norm.body,
      rotor: norm.rotor,
      drive: norm.drive,
      battery: norm.battery,
      aero: norm.aero,
      thrust: norm.thrust,
      bodyHex: fDef.bodyHex || 0x1E1B4B,
      accentHex: fDef.accentHex || 0xA3E635,
      vfxHex: rDef.vfxHex || 0xA3E635
    };
  }

  function applyLoadoutTo3D() {
    const visual = getPlayerCraftVisual();

    [showcaseRig, craftMeshes.get('p0')].forEach(rig => {
      if (!rig) return;
      rig.bodyMat.color.setHex(visual.bodyHex);
      if (rig.accentMat) rig.accentMat.color.setHex(visual.accentHex);
      rig.vfxMat.color.setHex(visual.vfxHex);
      if (rig.aeroXpengGroup) rig.aeroXpengGroup.visible = (visual.aero === 'aero2');
      if (rig.aeroApexGroup)  rig.aeroApexGroup.visible  = (visual.aero === 'aero3');
      if (rig.powerRaceGroup) rig.powerRaceGroup.visible = (visual.thrust === 'thrust2');
      if (rig.powerFactGroup) rig.powerFactGroup.visible = (visual.thrust === 'thrust3');
    });

    const equippedCopy = state && state.craftLoadout && state.craftLoadout.equipped
      ? Object.assign({}, state.craftLoadout.equipped)
      : null;
    const activeLiveryId = getLiveryDef(state.activeLivery).id;
    const p0Rig = craftMeshes.get('p0');
    if (p0Rig && !mapActive) {
      attachRaceLodToRig({ id: 'p0', isPlayer: true }, p0Rig, activeLiveryId);
    }
    if (state.viewMode === 'lobby' && lobbyAx07Viewer && equippedCopy && typeof lobbyAx07Viewer.updateLoadout === 'function') {
      lobbyAx07Viewer.updateLoadout(equippedCopy, activeLiveryId);
    }
    try {
      const detailPayload = Object.assign({}, visual, equippedCopy ? { equipped: equippedCopy } : {}, { livery: activeLiveryId });
      window.dispatchEvent(new CustomEvent('af1-game:craft-updated', { detail: detailPayload }));
    } catch (e) {}
  }

  function resizeThree() {
    const wrap = $('af1GameCanvasWrap');
    if (mapActive && mapView) { mapView.resize(); return; }
    if (!wrap || !renderer || !camera) return;
    const w = Math.max(1, wrap.clientWidth);
    const h = Math.max(1, wrap.clientHeight);
    const hd = Boolean(window.AF1Director && typeof window.AF1Director.isHdMode === 'function' && window.AF1Director.isHdMode());
    const pr = hd
      ? Math.min(4, Math.max(window.devicePixelRatio || 1, 1080 / Math.max(320, w)))
      : quality.ratio();
    renderer.setPixelRatio(pr);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }

  function getPilot3DTransform(p) {
    const safeProg = Number.isFinite(p.progress) ? ((p.progress % 1) + 1) % 1 : 0;
    if (p.inPit && pitEntryCurve && pitExitCurve && pitHubCenter) {
      const bayRig = pitBayRigs.get(p.id);
      const bayTop = bayRig ? bayRig.bayTopPos : pitHubCenter.clone().add(new THREE.Vector3(0, 6, 0));
      const entryEnd = pitEntryCurve.getPointAt(1.0);
      const exitStart = pitExitCurve.getPointAt(0.0);

      if (p.pitPhase === 'entry') {
        const u = Number.isFinite(p.pitProgress) ? Math.max(0, Math.min(1, p.pitProgress)) : 0;
        return { pos: pitEntryCurve.getPointAt(u).clone(), tan: pitEntryCurve.getTangentAt(u).clone() };
      }
      if (p.pitPhase === 'approach') {
        const t = Math.max(0, Math.min(1, p.pitSubProgress || 0));
        if (bayRig && bayRig.approachCurve) {
          return { pos: bayRig.approachCurve.getPointAt(t).clone(), tan: bayRig.approachCurve.getTangentAt(t).clone() };
        }
        const ease = t * t * (3 - 2 * t);
        const pos = new THREE.Vector3().lerpVectors(entryEnd, bayTop, ease);
        pos.y += Math.sin(t * Math.PI) * 4.8;
        const tan = new THREE.Vector3().subVectors(bayTop, entryEnd);
        if (tan.lengthSq() < 1e-4) tan.set(0, 0, 1);
        tan.normalize();
        return { pos, tan };
      }
      if (p.pitPhase === 'service') {
        const pos = bayTop.clone();
        const tan = new THREE.Vector3().subVectors(pitHubCenter, bayTop);
        tan.y = 0;
        if (tan.lengthSq() < 1e-4) tan.set(0, 0, 1);
        tan.normalize();
        return { pos, tan };
      }
      if (p.pitPhase === 'release_wait') {
        // 维修完毕起飞悬停在自家正方体维修站上方，等待官方放飞许可
        const pos = bayTop.clone();
        pos.y += 4.2;
        const tan = new THREE.Vector3().subVectors(pitHubCenter, bayTop);
        tan.y = 0;
        if (tan.lengthSq() < 1e-4) tan.set(0, 0, 1);
        tan.normalize();
        return { pos, tan };
      }
      if (p.pitPhase === 'exit_funnel') {
        // 获得官方放飞许可后，从正方体上方切入中心蓝色圈并俯冲进入蓝色离开隧道
        const t = Math.max(0, Math.min(1, p.pitSubProgress || 0));
        if (bayRig && bayRig.clearCurve) {
          return { pos: bayRig.clearCurve.getPointAt(t).clone(), tan: bayRig.clearCurve.getTangentAt(t).clone() };
        }
        const ease = t * t * (3 - 2 * t);
        const startHover = bayTop.clone();
        startHover.y += 4.2;
        const pos = new THREE.Vector3().lerpVectors(startHover, exitStart, ease);
        pos.y += Math.sin(t * Math.PI) * 2.4;
        const tan = new THREE.Vector3().subVectors(exitStart, startHover);
        if (tan.lengthSq() < 1e-4) tan.set(0, -1, 0);
        tan.normalize();
        return { pos, tan };
      }
      // exit: 蓝色单向玻璃离开隧道（向下加速再爬升汇入主赛道）
      const u = Number.isFinite(p.pitProgress) ? Math.max(0, Math.min(1, p.pitProgress)) : 0;
      return { pos: pitExitCurve.getPointAt(u).clone(), tan: pitExitCurve.getTangentAt(u).clone() };
    }
    const center = trackCurve.getPointAt(safeProg);
    const tan = trackCurve.getTangentAt(safeProg);
    tmpRight.crossVectors(tan, worldUp).normalize();
    const lateral = (p.laneOffset || 0) * (0.68 * TRACK_XZ_SCALE);
    const altShift = (p.currentAltVisual - 2) * (2.3 * TRACK_XZ_SCALE);
    const pos = center.clone().addScaledVector(tmpRight, lateral);
    pos.y += altShift;
    return { pos, tan };
  }

  function update3DScene(dt, nowMs) {
    if (!renderer || !scene || !camera) return;

    if (state.viewMode === 'lobby') {
      showroomGroup.visible = true;
      trackGroup.visible = false;
      if (showcaseRig) {
        showcaseRig.root.visible = !lobbyAx07Viewer;
        if (!lobbyAx07Viewer) {
          showcaseRig.root.position.y = 0.35 + Math.sin(nowMs * 0.0022) * 0.12;
          showcaseRig.root.rotation.y = state.showroomYaw;
        }
      }
      if (showroomBackdropTex) {
        showroomBackdropTex.offset.x = 0;
        showroomBackdropTex.offset.y = (nowMs * 0.000018) % 1;
      }
      if (showroomOuterArc) {
        showroomOuterArc.rotation.y -= dt * 0.42;
      }
      if (showroomPulseRing && showroomPulseMat) {
        const wave = (nowMs * 0.00045) % 1;
        showroomPulseRing.scale.setScalar(1.0 + wave * 0.52);
        showroomPulseMat.opacity = (1 - wave) * 0.58;
      }
      if (Math.abs(camera.fov - 45) > 0.1) { camera.fov = 45; camera.updateProjectionMatrix(); }
      camera.position.set(0, state.showroomZoom * 0.46, state.showroomZoom);
      camera.lookAt(0, 0.15, 0);
      if (showroomBackdropPlane) {
        showroomBackdropPlane.quaternion.copy(camera.quaternion);
      }
      AudioFX.updateMotorHum(false, 0, false, false);
      renderer.render(scene, camera);
      return;
    }

    showroomGroup.visible = false;
    trackGroup.visible = true;
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);

    state.pilots.forEach(p => {
      const rig = craftMeshes.get(p.id);
      if (!rig) return;
      const { pos, tan } = getPilot3DTransform(p);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;

      rig.root.position.copy(pos);
      tmpVec.copy(pos).add(tan);
      rig.model.lookAt(tmpVec);
      const targetRoll = (!p.dnf && !p.inPit) ? Math.max(-0.48, Math.min(0.48, -(p.laneVel || 0) * 0.045)) : 0;
      p.rollAngle = (p.rollAngle || 0) + (targetRoll - (p.rollAngle || 0)) * Math.min(1, dt * 8);
      rig.model.rotateZ(p.rollAngle);

      const targetBrakeAngle = p.isBraking && !p.dnf && !p.inPit ? 0.85 : 0;
      rig.leftBrake.rotation.y += (-targetBrakeAngle - rig.leftBrake.rotation.y) * Math.min(1, dt * 12);
      rig.rightBrake.rotation.y += (targetBrakeAngle - rig.rightBrake.rotation.y) * Math.min(1, dt * 12);

      rig.plumeCone.visible = !p.dnf && !p.inPit && !p.isBraking && p.speedKmh > 55;
      if (rig.plumeCone.visible) {
        rig.plumeCone.scale.set(1, 1, p.pace === 'attack' ? 1.35 : p.pace === 'eco' ? 0.65 : 1.0);
      }

      if (rig.beaconRing) {
        rig.beaconRing.visible = !p.dnf;
        rig.beaconRing.scale.setScalar(1.0 + pulse * 0.16);
        rig.beaconRing.material.opacity = 0.88 - pulse * 0.35;
      }

      // 实时 3D 气流可视化（低压尾流流线流动 / 下洗乱流红环抖动）
      if (rig.slipstreamGroup) {
        const showSlip = !p.dnf && !p.inPit && p.wakeState === 'slipstream' && p.speedKmh > 80;
        rig.slipstreamGroup.visible = showSlip;
        if (showSlip) {
          const flowShift = -((nowMs * 0.014) % 1.8);
          rig.slipstreamGroup.position.z = flowShift;
        }
      }
      if (rig.downwashGroup) {
        const showWash = !p.dnf && !p.inPit && p.wakeState === 'downwash' && p.speedKmh > 60;
        rig.downwashGroup.visible = showWash;
        if (showWash) {
          rig.downwashGroup.position.y = Math.sin(nowMs * 0.025) * 0.14;
          rig.downwashGroup.rotation.z = Math.sin(nowMs * 0.018) * 0.08;
        }
      }

      // 环形正方体维修站 & Bay 07 机械臂/升降换电/三色信号灯实时驱动
      const bayRig = pitBayRigs.get(p.id);
      if (bayRig) {
        const isApproaching = p.inPit && p.pitPhase === 'approach';
        const isServicing = p.inPit && p.pitPhase === 'service';
        const isWaitingRelease = p.inPit && p.pitPhase === 'release_wait';
        const baseRingY = bayRig.bay07 ? (bayRig.deckLocalY || 2.75) + 0.35 : (bayRig.cubeSize || 10.5) + 1.2;
        bayRig.swapRing.visible = isServicing || isWaitingRelease;
        if (isServicing || isWaitingRelease) {
          const sPulse = 0.88 + pulse * 0.38;
          bayRig.swapRing.scale.setScalar(sPulse);
          bayRig.swapRing.position.y = baseRingY + pulse * (bayRig.bay07 ? 1.2 : 2.2);
          bayRig.swapRingMat.color.setHex(isWaitingRelease ? 0x38BDF8 : (p.isPlayer ? 0xFACC15 : 0x4ADE80));
          bayRig.swapRingMat.opacity = 0.88 - pulse * 0.36;
          bayRig.padMat.opacity = 1.0;
          bayRig.cubeMat.emissiveIntensity = bayRig.baseEmissiveIntensity + 0.32 * pulse;
        } else {
          bayRig.padMat.opacity = bayRig.basePadOpacity;
          bayRig.cubeMat.emissiveIntensity = bayRig.baseEmissiveIntensity;
        }
        if (bayRig.bay07) {
          const b7 = bayRig.bay07;
          const sigMode = isWaitingRelease ? 'red' : (isServicing || isApproaching ? 'yellow' : 'green');
          setBay07Signal(b7, sigMode);

          const targetBlend = isServicing ? 1 : 0;
          b7.armBlend += (targetBlend - b7.armBlend) * Math.min(1, dt * 4.5);
          const bl = b7.armBlend;
          for (let aIdx = 0; aIdx < b7.arms.length; aIdx++) {
            const arm = b7.arms[aIdx];
            const workWave = isServicing ? Math.sin(nowMs * 0.0085 + aIdx * 1.4) * 0.065 : 0;
            if (arm.shoulder) arm.shoulder.rotation.x = arm.shoulderRestX + bl * 0.26 + workWave;
            if (arm.elbow) arm.elbow.rotation.x = arm.elbowRestX - bl * 0.34 - workWave * 0.7;
            if (arm.wrist) arm.wrist.rotation.x = arm.wristRestX + bl * 0.16;
            if (arm.tool && isServicing) arm.tool.rotation.y += dt * 6.8;
          }
          if (b7.lift) {
            const liftTargetY = isServicing
              ? b7.liftRestY - (b7.liftRestY - b7.liftLoweredY) * (0.5 + 0.5 * Math.sin(nowMs * 0.0045))
              : b7.liftRestY;
            b7.lift.position.y += (liftTargetY - b7.lift.position.y) * Math.min(1, dt * 5.0);
          }
        }
      }
    });

    if (weatherFxGroup && rainLines && windLines) {
      const isRain = state.weatherType === 'rain';
      const isWind = state.weatherType === 'tailwind' || state.weatherType === 'windshear';
      rainLines.visible = isRain;
      windLines.visible = isWind;
      if (isRain) {
        rainLines.position.y = -((nowMs * 0.085) % 42);
      }
      if (isWind) {
        windLines.material.color.setHex(state.weatherType === 'windshear' ? 0xF59E0B : 0x0EA5E9);
        windLines.position.x = ((nowMs * 0.09) % 48) - 24;
      }
    }

    if (safetyDroneObj) {
      safetyDroneObj.visible = state.safetyDroneActive;
      if (state.safetyDroneActive) {
        const scU = ((state.safetyDroneProgress % 1) + 1) % 1;
        const scPos = trackCurve.getPointAt(scU);
        const scTan = trackCurve.getTangentAt(scU);
        safetyDroneObj.position.copy(scPos);
        safetyDroneObj.lookAt(scPos.clone().add(scTan));
      }
    }

    // 预约进站或正在进站时点亮维修区蓝色引导线
    const playerPilot = state.pilots.find(x => x.id === 'p0') || state.pilots[0];
    if (pitGuideLine) {
      pitGuideLine.visible = !!(playerPilot && (playerPilot.pitRequested || playerPilot.inPit) && !playerPilot.dnf);
    }

    // 双视角 3D 镜头引擎（+ 进站换电自动低角度特写镜头）
    let desiredLook = new THREE.Vector3(0, TRACK_ALT_BASE + 8, 24);
    let desiredCam = new THREE.Vector3(0, TRACK_ALT_BASE + state.camHeight, state.camHeight * 0.62);
    let desiredFov = 45;
    let posLerp = Math.min(1, dt * 6.5);
    let lookLerp = Math.min(1, dt * 8.0);
    let hideSelfTag = false;

    const playerInPit = Boolean(playerPilot && playerPilot.inPit && !playerPilot.dnf && state.viewMode === 'race');
    if (!playerInPit) {
      pitCamSmoothFwdInit = false;
      pitCamLastPhase = '';
      pitCamPhaseElapsed = 0;
    }

    if (state.camMode === 'race' && playerPilot) {
      state.raceCamDist += (state.targetRaceCamDist - state.raceCamDist) * Math.min(1, dt * 9.0);
      const d = Math.max(0, Math.min(42, state.raceCamDist));
      if (playerInPit) {
        // 维修阶段主画面优化运镜：6 阶段无抖动跟随（进站垂降、等距降落、Bay 07 作业弧线、红绿灯放飞、单弧回场）
        const pitShot = computeMainPitFollowCamera(playerPilot, dt, d);
        desiredCam.copy(pitShot.camPos);
        desiredLook.copy(pitShot.lookPos);
        desiredFov = pitShot.fov;
        posLerp = pitShot.posLerp;
        lookLerp = pitShot.lookLerp;
        hideSelfTag = false;
      } else {
        const { pos, tan } = getPilot3DTransform(playerPilot);
        const fwd = tan.clone().normalize();

        // d = 0: 驾驶员座舱第一人称；d = 42: 后退至可看清完整 2.2x 管桶直径与城市天际线
        const cockpitFactor = Math.max(0, 1 - d / 2.2);
        const forwardShift = cockpitFactor * 0.32;
        const upOffset = 0.42 + d * 0.21;
        const lookAheadDist = 48 - d * 0.35;

        desiredCam.set(
          pos.x - fwd.x * (d - forwardShift),
          pos.y + upOffset,
          pos.z - fwd.z * (d - forwardShift)
        );
        desiredLook.set(
          pos.x + fwd.x * lookAheadDist,
          pos.y + 0.28 + d * 0.04,
          pos.z + fwd.z * lookAheadDist
        );
        desiredFov = 64 - (d / 42) * 6;
        posLerp = Math.min(1, dt * (d < 2.8 ? 18.0 : 11.0));
        lookLerp = Math.min(1, dt * 15.0);
        hideSelfTag = d < 2.6;
      }
    } else {
      state.camHeight += (state.targetCamHeight - state.camHeight) * Math.min(1, dt * 7);
      const rawOverviewBlend = Math.max(0, Math.min(1, (state.camHeight - 360) / 260));
      const overviewCenter = new THREE.Vector3(0, TRACK_ALT_BASE + 8, 24);
      const dirFocus = (window.AF1Director && typeof window.AF1Director.getFocusTarget === 'function')
        ? window.AF1Director.getFocusTarget()
        : 'player';
      const dirOrbit = (window.AF1Director && typeof window.AF1Director.getOrbitSpeed === 'function')
        ? window.AF1Director.getOrbitSpeed()
        : 0;
      if (dirOrbit && !state.draggingManagerCam) {
        state.managerYaw += dt * dirOrbit;
      }
      if (dirFocus === 'pit' && pitHubCenter) {
        desiredLook.copy(pitHubCenter);
      } else if (playerPilot) {
        const { pos } = getPilot3DTransform(playerPilot);
        if (playerInPit) {
          // 俯瞰模式下进站期间：不强制切视角，柔和锁定主机与 Bay 07 焦点，防止高空漂移脱靶
          const bayRig = pitBayRigs.get(playerPilot.id);
          const pitTarget = (playerPilot.pitPhase === 'service' && bayRig && bayRig.bayTopPos)
            ? bayRig.bayTopPos
            : pos;
          const pitOverviewBlend = rawOverviewBlend * 0.22;
          desiredLook.lerpVectors(pitTarget, overviewCenter, pitOverviewBlend);
          lookLerp = 1 - Math.exp(-7.5 * dt);
          posLerp = 1 - Math.exp(-5.8 * dt);
        } else {
          desiredLook.lerpVectors(pos, overviewCenter, rawOverviewBlend);
        }
      } else {
        desiredLook.copy(overviewCenter);
      }
      const orbitRadius = Math.max(10, state.camHeight * 1.02);
      const clampedPitch = Math.max(0.18, Math.min(1.38, state.managerPitch));
      const horiz = Math.cos(clampedPitch) * orbitRadius;
      const vert = Math.sin(clampedPitch) * orbitRadius;
      desiredCam.set(
        desiredLook.x + Math.sin(state.managerYaw) * horiz,
        desiredLook.y + vert,
        desiredLook.z + Math.cos(state.managerYaw) * horiz
      );
      desiredFov = 45;
      if (state.draggingManagerCam) {
        posLerp = Math.min(1, dt * 18);
        lookLerp = Math.min(1, dt * 18);
      }
    }

    if (Math.abs(camera.fov - desiredFov) > 0.08) {
      camera.fov += (desiredFov - camera.fov) * Math.min(1, dt * 8);
      camera.updateProjectionMatrix();
    }

    if (Number.isFinite(desiredCam.x) && Number.isFinite(desiredCam.y) && Number.isFinite(desiredCam.z)) {
      camCurrentPos.lerp(desiredCam, posLerp);
      camCurrentLook.lerp(desiredLook, lookLerp);
    }
    camera.position.copy(camCurrentPos);
    camera.lookAt(camCurrentLook);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();

    const wrap = $('af1GameCanvasWrap');
    const cssHeight = (renderer && renderer.domElement && renderer.domElement.clientHeight) || (wrap && wrap.clientHeight) || 600;
    const fullAtPx = Math.max(170, Math.min(310, cssHeight * 0.6));
    const secNow = nowMs * 0.001;
    let anyLodMarker = false;

    state.pilots.forEach(pl => {
      const rObj = craftMeshes.get(pl.id);
      if (!rObj || !rObj.lodCtrl) return;
      const lodSt = rObj.lodCtrl.update(camera, cssHeight, secNow, dt, {
        limit: pl.isPlayer ? 3 : 2,
        fullAt: fullAtPx
      });
      if (!pl.dnf && lodSt.marker > 0.02) anyLodMarker = true;
    });

    const p0BayRig = pitBayRigs.get('p0');
    if (p0BayRig) {
      const dirPitFocus = Boolean(window.AF1Director && typeof window.AF1Director.getFocusTarget === 'function' && window.AF1Director.getFocusTarget() === 'pit');
      const camNearBay = Boolean(p0BayRig.bayCenterPos && camera.position.distanceTo(p0BayRig.bayCenterPos) < 95);
      setBay07HighDetail(p0BayRig, playerInPit || dirPitFocus || camNearBay);
    }
    renderer.render(scene, camera);

    const tagEl = $('af1GameTagP0');
    const dotsWrap = $('af1GameOverviewDots');
    const rig = craftMeshes.get('p0');
    if (wrap && tagEl && rig) {
      const w = wrap.clientWidth, h = wrap.clientHeight;
      const isOverviewDots = (state.camMode === 'manager' && state.camHeight >= 340);
      if (dotsWrap) {
        if (isOverviewDots || anyLodMarker) {
          if (dotsWrap.childElementCount !== state.pilots.length) {
            dotsWrap.innerHTML = state.pilots.map(pl =>
              `<div id="af1GameDot_${pl.id}" class="af1-game-overview-dot" style="background:${pl.isPlayer ? '#FFFFFF' : pl.badgeColor}; color:${pl.isPlayer ? '#1D1D1F' : '#FFFFFF'}; border-color:${pl.isPlayer ? '#1D1D1F' : '#FFFFFF'}">${pl.rank}</div>`
            ).join('');
          }
          dotsWrap.classList.remove('hidden');
          state.pilots.forEach(pl => {
            const dEl = $(`af1GameDot_${pl.id}`);
            const rObj = craftMeshes.get(pl.id);
            if (!dEl || !rObj) return;
            if (pl.dnf) { dEl.style.display = 'none'; return; }
            const markerAlpha = isOverviewDots ? 1 : (rObj.lodCtrl ? rObj.lodCtrl.state.marker : 0);
            if (markerAlpha <= 0.02) { dEl.style.display = 'none'; return; }
            const pv = rObj.root.position.clone();
            pv.project(camera);
            if (pv.z > 1) { dEl.style.display = 'none'; }
            else {
              dEl.style.display = 'flex';
              dEl.style.opacity = markerAlpha.toFixed(2);
              dEl.textContent = String(pl.rank);
              dEl.style.left = `${((pv.x * 0.5 + 0.5) * w).toFixed(1)}px`;
              dEl.style.top  = `${((-pv.y * 0.5 + 0.5) * h).toFixed(1)}px`;
              dEl.style.zIndex = pl.isPlayer ? '20' : '10';
            }
          });
        } else {
          dotsWrap.classList.add('hidden');
        }
      }

      if (hideSelfTag) {
        tagEl.classList.add('hidden');
      } else {
        const projV = rig.root.position.clone();
        projV.y += isOverviewDots ? 5.2 : 3.3;
        projV.project(camera);
        if (projV.z > 1) tagEl.classList.add('hidden');
        else {
          tagEl.classList.remove('hidden');
          tagEl.style.left = `${((projV.x * 0.5 + 0.5) * w).toFixed(1)}px`;
          tagEl.style.top = `${((-projV.y * 0.5 + 0.5) * h).toFixed(1)}px`;
        }
      }
    }

    const hLabel = $('af1GameCamHeightText');
    if (hLabel) {
      if (state.camMode === 'race') {
        if (state.targetRaceCamDist <= 2.5) hLabel.textContent = '比赛视角：驾驶员第一人称 (滚轮后退)';
        else if (state.targetRaceCamDist >= 23) hLabel.textContent = '比赛视角：完整赛道管径 + 赛机';
        else hLabel.textContent = '比赛视角：追尾竞速跟拍 (滚轮前后调距)';
      } else {
        if (state.targetCamHeight >= 480) hLabel.textContent = '经理视角：高空全景 (完整赛道与维修站)';
        else if (state.targetCamHeight <= 24) hLabel.textContent = '经理视角：低空贴近细节 (zavaEV1)';
        else hLabel.textContent = '经理视角：中空居中跟拍 (zavaEV1)';
      }
    }
  }

  // =========================================================================
  // VIEW SWITCHER & 5-CATEGORY PARTS WAREHOUSE RENDERER
  // =========================================================================
  function setViewMode(mode) {
    state.viewMode = mode;
    const isLobby = mode === 'lobby';
    if (!isLobby) {
      useMap(preferMap || glUnavailable);
      if (!mapActive && !renderer) initRaceDisplay();
    }
    if (matchMedia('(max-width:1023px)').matches) window.scrollTo(0,0);
    $('af1ShowRank').setAttribute('aria-expanded','false');
    const viewRoot = $('viewAf1Game');
    if (viewRoot) viewRoot.classList.toggle('af1-game-race-mode', !isLobby);

    const raceTopBtns = $('af1GameRaceTopBtns');
    if (raceTopBtns) {
      raceTopBtns.classList.toggle('hidden', isLobby);
      raceTopBtns.classList.toggle('flex', !isLobby);
    }

    $('af1GameLeftLobby').classList.toggle('hidden', !isLobby);
    $('af1GameLeftLobby').classList.toggle('flex', isLobby);
    $('af1GameLeftRace').classList.toggle('hidden', isLobby);
    $('af1GameLeftRace').classList.toggle('flex', !isLobby);

    $('af1GameCenterLobbyBar').classList.toggle('hidden', !isLobby);
    $('af1GameCenterLobbyBar').classList.toggle('flex', isLobby);

    $('af1GameRightLobby').classList.toggle('hidden', !isLobby);
    $('af1GameRightLobby').classList.toggle('flex', isLobby);
    $('af1GameRightRace').classList.toggle('hidden', isLobby);
    $('af1GameRightRace').classList.toggle('flex', !isLobby);

    $('af1GameTagLayer').classList.toggle('hidden', isLobby);
    $('af1GameCanvasLapPill').classList.toggle('hidden', isLobby);
    $('af1GameCanvasLapPill').classList.toggle('flex', !isLobby);
    $('af1GameWeatherIconBox').classList.toggle('hidden', isLobby);
    $('af1GameWeatherIconBox').classList.toggle('flex', !isLobby);
    const ax07Layer = $('af1GameLobbyAx07Layer');
    if (ax07Layer) ax07Layer.classList.toggle('hidden', !isLobby);
    if (lobbyAx07Viewer && typeof lobbyAx07Viewer.setVisible === 'function') {
      lobbyAx07Viewer.setVisible(isLobby);
    }
    if (isLobby) {
      AudioFX.updateMotorHum(false,0,false,false);
      $('af1GameLightsBox').classList.add('hidden');
      $('af1GameLightsBox').classList.remove('flex');
    }

    if (isLobby) {
      $('af1GameCanvasWrap').classList.remove('cursor-pointer');
      $('af1GameCanvasWrap').classList.add('cursor-grab');
      syncLobbyUI();
    } else {
      $('af1GameCanvasWrap').classList.remove('cursor-grab');
      $('af1GameCanvasWrap').classList.add('cursor-pointer');
      initRaceGrid();
      syncCameraDockButtons();
    }
    applyRaceAtmosphere();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(resizeThree);
    setTimeout(resizeThree, 60);
  }

  function hexToCss(num, fallback = '#FACC15') {
    if (typeof num !== 'number') return fallback;
    return '#' + num.toString(16).padStart(6, '0').toUpperCase();
  }

  // 为每个独立零件生成专属 3D 立体外观图（展示形状、涂装/涂鸦纹理与品牌徽标）
  function renderPartArtworkSVG(item, large = false) {
    const primary = hexToCss(item.bodyHex, '#FACC15');
    const accent = hexToCss(item.accentHex, '#DC2626');
    const vfx = hexToCss(item.vfxHex || item.accentHex, '#EAB308');
    const bCode = item.brandCode || 'AF1';
    const badgeBg = bCode === 'DJI' ? '#0F172A' : bCode === 'XP' ? '#EA580C' : bCode === 'EH' ? '#0284C7' : bCode === 'FX' ? '#7E22CE' : '#E5E7EB';
    const badgeFg = (bCode === 'AF1' || bCode === 'S+') ? '#1D1D1F' : '#FFFFFF';
    const wCls = large ? 'w-[72px] h-[56px]' : 'w-[60px] h-[48px]';

    let shapeSvg = '';
    if (item.cat === 'fuselage') {
      const graffiti = item.pattern === 'chevron'
        ? `<polygon points="22,25 32,20 38,22 28,27" fill="${accent}"/><polygon points="36,20 44,17 49,19 41,22" fill="#FFFFFF" opacity="0.85"/>`
        : item.pattern === 'bolt'
        ? `<polyline points="18,27 32,20 35,23 50,16" fill="none" stroke="${accent}" stroke-width="2.6" stroke-linecap="round"/>`
        : item.pattern === 'carbon'
        ? `<line x1="20" y1="26" x2="48" y2="17" stroke="${accent}" stroke-width="2.2"/><line x1="25" y1="29" x2="52" y2="20" stroke="#F8FAFC" stroke-width="1" opacity="0.6"/>`
        : `<line x1="16" y1="27" x2="56" y2="18" stroke="${accent}" stroke-width="3"/><line x1="18" y1="28" x2="54" y2="19.5" stroke="#FFFFFF" stroke-width="1"/>`;
      shapeSvg = `
        <polygon points="8,30 22,36 62,23 54,18" fill="#0F172A" opacity="0.22"/>
        <polygon points="10,27 26,14 60,21 30,33" fill="${primary}" stroke="#1D1D1F" stroke-width="1.3" stroke-linejoin="round"/>
        <polygon points="10,27 30,33 30,38 10,32" fill="#1E293B"/>
        <polygon points="30,33 60,21 60,25 30,38" fill="${primary}" opacity="0.82"/>
        ${graffiti}
        <ellipse cx="33" cy="21" rx="8.5" ry="4" transform="rotate(-11 33 21)" fill="#0B132B" stroke="#94A3B8" stroke-width="1"/>
        <polygon points="55,19 65,22 61,24" fill="${accent}"/>
      `;
    } else if (item.cat === 'rotors') {
      shapeSvg = `
        <ellipse cx="36" cy="30" rx="23" ry="11" fill="#0F172A"/>
        <ellipse cx="36" cy="26" rx="23" ry="11" fill="${primary}" stroke="#1E293B" stroke-width="1.4"/>
        <ellipse cx="36" cy="25" rx="19" ry="8.8" fill="#E2E8F0" fill-opacity="0.45" stroke="${vfx}" stroke-width="2.4"/>
        <line x1="18" y1="25" x2="54" y2="25" stroke="#CBD5E1" stroke-width="2"/>
        <line x1="36" y1="16.5" x2="36" y2="33.5" stroke="#CBD5E1" stroke-width="2"/>
        <ellipse cx="36" cy="24" rx="5" ry="3.2" fill="#CBD5E1" stroke="#0F172A" stroke-width="1"/>
        <polygon points="33,23 36,16 39,23" fill="${accent}"/>
      `;
    } else if (item.cat === 'battery') {
      shapeSvg = `
        <polygon points="13,18 36,9 59,18 36,27" fill="${primary}" stroke="#1E293B" stroke-width="1.2"/>
        <polygon points="13,18 36,27 36,41 13,32" fill="#0F172A"/>
        <polygon points="36,27 59,18 59,32 36,41" fill="#1E293B"/>
        <polygon points="17,23 33,29 33,33 17,27" fill="${accent}"/>
        <polygon points="17,29 29,34 29,37 17,32" fill="${accent}" opacity="0.65"/>
        <path d="M37 12 L31 18.5 H36.5 L34.5 24 L41.5 17 H36 Z" fill="${accent}" stroke="#FFFFFF" stroke-width="0.6"/>
      `;
    } else if (item.cat === 'aero') {
      shapeSvg = `
        <polygon points="12,24 52,12 60,18 20,30" fill="#1E293B" stroke="#0F172A" stroke-width="1.2"/>
        <polygon points="15,18 53,7 58,12 20,23" fill="${primary}" stroke="#1D1D1F" stroke-width="1.2"/>
        <polygon points="17,17 53,6.5 55,8.5 19,19" fill="#FFFFFF" opacity="0.85"/>
        <polygon points="10,20 18,26 18,40 10,34" fill="${accent}" stroke="#1D1D1F" stroke-width="1.1"/>
        <polygon points="52,8 60,14 60,28 52,22" fill="${accent}" stroke="#1D1D1F" stroke-width="1.1"/>
        <line x1="30" y1="26" x2="30" y2="38" stroke="#475569" stroke-width="2.5"/>
        <line x1="42" y1="22" x2="42" y2="34" stroke="#475569" stroke-width="2.5"/>
      `;
    } else {
      // power (rear variable-pitch thruster nacelle)
      shapeSvg = `
        <ellipse cx="23" cy="26" rx="11" ry="14" fill="#0F172A"/>
        <polygon points="23,12 48,16 48,36 23,40" fill="${primary}" stroke="#1E293B" stroke-width="1.2"/>
        <polygon points="28,15 44,17.5 44,21 28,19" fill="${accent}"/>
        <ellipse cx="48" cy="26" rx="7.5" ry="10" fill="#1E293B" stroke="${accent}" stroke-width="2.4"/>
        <polygon points="48,21 63,26 48,31" fill="#CBD5E1" stroke="#334155" stroke-width="1"/>
        <line x1="25" y1="30" x2="43" y2="32" stroke="#94A3B8" stroke-width="1.3" opacity="0.7"/>
      `;
    }

    return `
      <div class="relative ${wCls} shrink-0 rounded-[12px] bg-gradient-to-br from-[#F8FAFC] to-[#EEF2F6] border border-[#E2E8F0] flex items-center justify-center overflow-hidden shadow-inner">
        <svg viewBox="0 0 72 52" class="w-full h-full" aria-hidden="true">${shapeSvg}</svg>
        <span class="absolute top-1 left-1 px-1 py-[1px] rounded-[5px] text-[8px] font-black leading-none tracking-tight shadow-sm" style="background:${badgeBg}; color:${badgeFg};">${bCode}</span>
      </div>
    `;
  }

  function renderCatMiniIconSVG(catKey) {
    if (catKey === 'body') {
      return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><polygon points="4,15 16,6 32,12 18,20" fill="#CBD5E1" stroke="#475569" stroke-width="1.4"/><ellipse cx="18" cy="11.5" rx="4.5" ry="2.2" fill="#0F172A"/></svg>';
    }
    if (catKey === 'rotor') {
      return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><ellipse cx="18" cy="12" rx="12" ry="5.8" fill="#E2E8F0" fill-opacity="0.85" stroke="#64748B" stroke-width="1.8"/><circle cx="18" cy="12" r="2.8" fill="#0F172A"/></svg>';
    }
    if (catKey === 'drive') {
      return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><rect x="9" y="5" width="18" height="14" rx="4" fill="#334155" stroke="#64748B" stroke-width="1.4"/><line x1="13" y1="9" x2="23" y2="9" stroke="#CBD5E1" stroke-width="1.6"/><line x1="13" y1="13" x2="23" y2="13" stroke="#CBD5E1" stroke-width="1.6"/><circle cx="18" cy="17" r="1.4" fill="#A3E635"/></svg>';
    }
    if (catKey === 'battery') {
      return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><rect x="6" y="6" width="24" height="13" rx="3" fill="#334155" stroke="#64748B" stroke-width="1.4"/><path d="M19 8 L15.5 12.8 H18.5 L17 16.5 L21 11.4 H18 Z" fill="#94A3B8"/></svg>';
    }
    if (catKey === 'aero') {
      return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><polygon points="6,11 28,5 31,9 9,15" fill="#CBD5E1" stroke="#475569" stroke-width="1.2"/><polygon points="5,10 9,14 9,20 5,16" fill="#475569"/><polygon points="28,4 32,8 32,15 28,11" fill="#475569"/></svg>';
    }
    return '<svg class="w-4 h-3.5 shrink-0" viewBox="0 0 36 24" aria-hidden="true"><ellipse cx="13" cy="12" rx="6.5" ry="7.5" fill="#334155" stroke="#94A3B8" stroke-width="1.2"/><polygon points="13,4.5 25,7 25,17 13,19.5" fill="#475569"/><ellipse cx="25" cy="12" rx="4" ry="5.2" fill="#CBD5E1" stroke="#475569" stroke-width="1.2"/></svg>';
  }

  function renderPartCardArtwork(item, heightCls = 'h-[72px]', muted = false) {
    const liv = getLiveryDef(state.activeLivery);
    const imgUrl = `${liv.cardsDir}${encodeURIComponent(item.id)}.webp`;
    const filterCls = muted ? 'opacity-70 saturate-50' : '';
    return `
      <div class="relative w-full ${heightCls} shrink-0 flex items-center justify-center overflow-hidden">
        <img src="${imgUrl}" alt="${item.name}" loading="lazy" decoding="async" class="w-[94%] h-[94%] object-contain pointer-events-none select-none ${filterCls}" />
      </div>
    `;
  }

  function renderLiverySwitcher() {
    const bar = $('af1GameLiveryBar');
    if (!bar) return;
    const currentId = getLiveryDef(state.activeLivery).id;
    bar.innerHTML = `
      <div class="grid grid-cols-3 gap-1.5" role="group" aria-label="涂装切换">
        ${LIVERIES.map((liv) => {
          const isActive = liv.id === currentId;
          const swatchHtml = `<span class="w-2.5 h-2.5 rounded-full shrink-0 border border-black/10" style="background:linear-gradient(135deg,${liv.swatch[0]} 50%,${liv.swatch[1]} 50%);"></span>`;
          if (!liv.ready) {
            return `
              <button type="button" data-af1-livery="${liv.id}" disabled title="${liv.label}（待接入新涂装）" class="h-8 px-2 rounded-[10px] border border-dashed border-[#CBD5E1] bg-[#F8FAFC] text-[#94A3B8] text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-not-allowed select-none">
                ${swatchHtml}
                <span class="truncate">${liv.label}</span>
              </button>
            `;
          }
          const activeCls = isActive
            ? 'bg-[#E5E7EB] text-[#1D1D1F] border-[#CBD5E1] shadow-inner'
            : 'bg-white text-[#424245] border-[#E2E8F0] hover:bg-[#F3F4F6] hover:text-[#1D1D1F]';
          return `
            <button type="button" data-af1-livery="${liv.id}" aria-pressed="${isActive}" title="切换涂装：${liv.label}" class="h-8 px-2 rounded-[10px] border text-[11px] font-extrabold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${activeCls}">
              ${swatchHtml}
              <span class="truncate">${liv.label}</span>
            </button>
          `;
        }).join('')}
      </div>
    `;
  }

  function renderPartsOverview() {
    renderLiverySwitcher();
    const grid = $('af1GameOverviewGrid');
    if (!grid) return;

    const loadout = state.craftLoadout;
    // 六大核心组件对称 3×2 网格（上排：机身 / 旋翼 / 电驱；下排：电池 / 气动件 / 尾部推进器）
    grid.innerHTML = `
      <div class="grid grid-cols-3 gap-2">
        ${PART_CATEGORIES.map((c) => {
          const eqId = loadout.equipped[c.key];
          const eqDef = getPartDef(eqId);
          const wear = Math.round(loadout.wear[c.key]);
          const active = state.activePartCat === c.key;
          const rarity = getPartRarity(eqDef);
          const rarityStyle = getRarityCardStyle(rarity, false);
          const wearBarCol = getWearBarColor(wear);
          const activeRing = active ? 'ring-2 ring-[#1D1D1F] ring-offset-1' : 'hover:brightness-[0.98]';
          return `
            <button type="button" data-af1-overview-cat="${c.key}" title="${c.label} · ${eqDef.name}（耐久 ${wear}%）" aria-label="${c.label} ${eqDef.name}" style="${rarityStyle}" class="relative rounded-[14px] border-[1.5px] p-1.5 transition-all cursor-pointer flex flex-col gap-1 ${activeRing}">
              ${renderPartCardArtwork(eqDef, 'h-[62px]', false)}
              <div class="h-1.5 w-full rounded-full bg-white/85 overflow-hidden shadow-inner">
                <div class="h-full rounded-full transition-all duration-150" style="width:${wear}%; background:${wearBarCol};"></div>
              </div>
            </button>
          `;
        }).join('')}
      </div>
    `;
  }

  function renderPartsCatalog() {
    renderPartsOverview();
    const container = $('af1GamePartsCatalogBody');
    if (!container) return;

    const loadout = state.craftLoadout;
    const pinnedCat = state.activePartCat;

    // 所选分类置顶，其余分类按默认顺序紧随其后
    const orderedCats = [
      ...PART_CATEGORIES.filter(c => c.key === pinnedCat),
      ...PART_CATEGORIES.filter(c => c.key !== pinnedCat)
    ];

    const checkIconSvg = '<svg class="w-3 h-3" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const html = orderedCats.map(catObj => {
      const cat = catObj.key;
      const isPinned = cat === pinnedCat;
      const eqId = loadout.equipped[cat];
      const eqWear = Math.round(loadout.wear[cat]);
      const catItems = PARTS_CATALOG.filter(item => item.cat === cat);

      const ownedUniqueCount = catItems.filter(item => item.id === eqId || (state.inventory[item.id] || 0) > 0).length;

      const sortedItems = [...catItems].sort((a, b) => (a.level || 1) - (b.level || 1));

      const cardsHtml = sortedItems.map(item => {
        const isEquipped = item.id === eqId;
        const qty = state.inventory[item.id] || 0;
        const isOwned = isEquipped || qty > 0;
        const rarity = getPartRarity(item);
        const rarityStyle = getRarityCardStyle(rarity, !isOwned);
        const wearBarCol = getWearBarColor(eqWear);

        let statusBadge = '';
        if (isEquipped) {
          statusBadge = `<span class="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-white/95 text-[#1D1D1F] border border-[#94A3B8] inline-flex items-center justify-center shadow-sm" title="当前已装配">${checkIconSvg}</span>`;
        } else if (qty > 0) {
          statusBadge = `<span class="absolute top-1.5 right-1.5 px-1.5 py-[1px] rounded-[5px] bg-[#1D1D1F]/85 text-white text-[8px] font-black leading-tight af1-game-tabular">×${qty}</span>`;
        } else {
          statusBadge = `<span class="absolute top-1.5 right-1.5 px-1.5 py-[1px] rounded-[5px] bg-white/90 text-[#6E6E73] border border-[#E2E8F0] text-[8px] font-bold leading-tight">未获得</span>`;
        }

        let footerHtml = '';
        if (isEquipped) {
          const wearBar = `<div class="h-1.5 w-full rounded-full bg-white/85 overflow-hidden shadow-inner"><div class="h-full rounded-full" style="width:${eqWear}%; background:${wearBarCol};"></div></div>`;
          if (eqWear < 100 && qty > 0) {
            footerHtml = `
              <div class="space-y-1">
                ${wearBar}
                <button type="button" data-af1-action="replace" data-af1-part="${item.id}" class="arcade-btn arcade-btn-yellow w-full py-0.5 px-1 text-[10px] font-extrabold">换新</button>
              </div>
            `;
          } else if (eqWear < 100 && item.obtain === 'buy') {
            const canAfford = state.coins >= item.price;
            footerHtml = `
              <div class="space-y-1">
                ${wearBar}
                <button type="button" data-af1-action="buy" data-af1-part="${item.id}" class="arcade-btn arcade-btn-cream ${canAfford ? '' : 'opacity-50'} w-full py-0.5 px-1 text-[10px] font-bold af1-game-tabular">${item.price.toLocaleString()}币</button>
              </div>
            `;
          } else {
            footerHtml = `<div class="pt-1 pb-0.5">${wearBar}</div>`;
          }
        } else if (qty > 0) {
          if (item.obtain === 'buy') {
            const canAfford = state.coins >= item.price;
            footerHtml = `
              <div class="flex items-center gap-1">
                <button type="button" data-af1-action="equip" data-af1-part="${item.id}" class="arcade-btn arcade-btn-yellow flex-1 py-1 px-1 text-[10px] font-extrabold">装备</button>
                <button type="button" data-af1-action="buy" data-af1-part="${item.id}" title="${item.price.toLocaleString()} 币再购 1 件" class="arcade-btn arcade-btn-cream ${canAfford ? '' : 'opacity-50'} px-1.5 py-1 text-[10px] font-bold shrink-0">+</button>
              </div>
            `;
          } else {
            footerHtml = `<button type="button" data-af1-action="equip" data-af1-part="${item.id}" class="arcade-btn arcade-btn-yellow w-full py-1 px-1 text-[10px] font-extrabold">装备</button>`;
          }
        } else {
          if (item.obtain === 'buy') {
            const canAfford = state.coins >= item.price;
            footerHtml = `<button type="button" data-af1-action="buy" data-af1-part="${item.id}" class="arcade-btn arcade-btn-cream ${canAfford ? '' : 'opacity-50'} w-full py-1 px-1 text-[10px] font-bold af1-game-tabular">${item.price.toLocaleString()}币</button>`;
          } else {
            const met = (item.reqRaces && state.racesCompleted >= item.reqRaces) || (item.reqWins && state.winsCount >= item.reqWins);
            const claimed = !!state.claimedQuests[item.id];
            if (claimed) {
              footerHtml = `<div class="w-full py-1 px-1 rounded-full bg-white/80 text-center text-[9px] font-bold text-[#6E6E73]">已领取</div>`;
            } else if (met) {
              footerHtml = `<button type="button" data-af1-action="claim" data-af1-part="${item.id}" class="arcade-btn arcade-btn-yellow w-full py-1 px-1 text-[10px] font-extrabold">领取</button>`;
            } else {
              const reqTxt = item.reqRaces ? `完赛${item.reqRaces}站` : item.reqWins ? `夺冠${item.reqWins}次` : '赛事解锁';
              footerHtml = `<div class="w-full py-1 px-1 rounded-full bg-white/80 text-center text-[9px] font-bold text-[#6E6E73] truncate">${reqTxt}</div>`;
            }
          }
        }

        const eqRing = isEquipped ? 'ring-2 ring-[#1D1D1F] ring-offset-1' : '';
        return `
          <div style="${rarityStyle}" title="${item.name} · ${item.brand} · ${item.desc}" class="relative rounded-[14px] border-[1.5px] p-1.5 flex flex-col gap-1 ${eqRing}">
            ${statusBadge}
            ${renderPartCardArtwork(item, 'h-[68px]', !isOwned)}
            <div class="mt-auto">${footerHtml}</div>
          </div>
        `;
      }).join('');

      return `
        <section data-af1-lib-cat="${cat}" class="space-y-1.5">
          <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[10px] ${isPinned ? 'bg-[#E5E7EB] text-[#1D1D1F] border border-[#CBD5E1]' : 'bg-[#F8FAFC] text-[#424245] border border-[#E2E8F0]'} af1-game-tabular">
            <div class="flex items-center gap-1.5 min-w-0">
              ${renderCatMiniIconSVG(cat)}
              <span class="text-[11px] font-extrabold tracking-tight truncate">${catObj.label}</span>
              ${isPinned ? '<span class="px-1.5 py-[1px] rounded-full bg-white text-[#1D1D1F] border border-[#CBD5E1] text-[9px] font-extrabold leading-tight">置顶</span>' : ''}
            </div>
            <span class="text-[11px] font-black ${isPinned ? 'text-[#1D1D1F]' : 'text-[#6E6E73]'}">${ownedUniqueCount}/${catItems.length}</span>
          </div>
          <div class="grid grid-cols-3 gap-2">
            ${cardsHtml}
          </div>
        </section>
      `;
    }).join('');

    container.innerHTML = html;
  }

  function renderLeagueStandingsModal() {
    const listEl = $('af1GameLeagueList');
    const subEl = $('af1GameLeagueSub');
    if (!listEl) return;
    const curCirc = getCurrentCircuit();
    if (subEl) {
      subEl.textContent = `第 ${state.round} 站 (${curCirc.name}) · 已完赛 ${state.racesCompleted} 站 · 单站前 8 名得分`;
    }
    const sorted = [...PILOT_ROSTER].sort((a, b) => (state.seasonPoints[b.id] || 0) - (state.seasonPoints[a.id] || 0));
    const leaderPts = sorted[0] ? (state.seasonPoints[sorted[0].id] || 0) : 0;

    listEl.innerHTML = sorted.map((cfg, idx) => {
      const pts = state.seasonPoints[cfg.id] || 0;
      const rank = idx + 1;
      const gap = leaderPts - pts;
      const rankBadge = rank === 1 ? 'bg-white text-[#1D1D1F] border-[#1D1D1F]'
        : rank === 2 ? 'bg-[#F1F5F9] text-[#334155] border-[#CBD5E1]'
        : rank === 3 ? 'bg-[#FFEDD5] text-[#9A3412] border-[#FDBA74]'
        : 'bg-white text-[#6E6E73] border-[#E5E7EB]';
      const rowBg = cfg.isPlayer ? 'bg-white ring-1 ring-inset ring-[#1D1D1F]/20' : 'bg-white';
      const gapText = rank === 1 ? (leaderPts > 0 ? '领跑榜首' : '并列首位') : `-${gap} 分`;

      return `
        <div class="px-4 py-2.5 flex items-center justify-between gap-3 ${rowBg} af1-game-tabular">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-6 h-6 rounded-full border text-[11px] font-black inline-flex items-center justify-center shrink-0 ${rankBadge}">${rank}</span>
            <span class="w-1.5 h-6 rounded-full shrink-0" style="background:${cfg.badgeColor}"></span>
            <div class="min-w-0">
              <div class="text-xs font-extrabold text-[#1D1D1F] truncate">${cfg.isPlayer ? '★ ' : ''}${cfg.teamName}</div>
              <div class="text-[10px] text-[#6E6E73] truncate">${cfg.name}</div>
            </div>
          </div>
          <div class="text-right shrink-0">
            <div class="text-sm font-black text-[#1D1D1F]">${pts} <span class="text-[10px] font-bold text-[#6E6E73]">分</span></div>
            <div class="text-[10px] font-semibold ${rank === 1 ? 'text-[#1D1D1F]' : 'text-[#6E6E73]'}">${gapText}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  function syncLobbyUI() {
    const sortedPilots = [...PILOT_ROSTER].sort((a, b) => (state.seasonPoints[b.id] || 0) - (state.seasonPoints[a.id] || 0));
    const myRank = sortedPilots.findIndex(p => p.isPlayer) + 1;
    const myPts = state.seasonPoints.p0 || 0;
    const topSpeed = getCraftBaseTopSpeed();
    const totalDur = getCraftTotalDurability();

    const curCirc = getCurrentCircuit();
    $('af1GameRoundBadge').textContent = curCirc.name;
    $('af1GameCoinsDisplay').textContent = state.coins.toLocaleString();
    $('af1GameProfileRank').textContent = `第 ${myRank} 名 · 总榜`;
    $('af1GameProfilePts').textContent = String(myPts);
    $('af1GameProfileRaces').textContent = String(state.racesCompleted);
    $('af1GameProfileWins').textContent = String(state.winsCount);

    if ($('af1GameWarehouseTitle')) $('af1GameWarehouseTitle').textContent = '零件仓库 · zavaEV1';
    if ($('af1GameCraftSpeedStat')) $('af1GameCraftSpeedStat').textContent = `综合评分 ${getCraftOverallRating()}`;
    if ($('af1GameLeftSpeedPill')) $('af1GameLeftSpeedPill').textContent = `${topSpeed} km/h`;

    const durTxt = $('af1GameCraftTotalDur');
    if (durTxt) {
      durTxt.textContent = `总耐久 ${totalDur}%`;
      durTxt.className = `text-xs font-black af1-game-tabular ${totalDur < 45 ? 'text-[#DC2626]' : totalDur < 75 ? 'text-[#1D1D1F]' : 'text-[#15803D]'}`;
    }
    const durBar = $('af1GameCraftDurBar');
    if (durBar) {
      durBar.style.width = `${totalDur}%`;
      durBar.className = `h-full transition-all duration-150 ${totalDur < 45 ? 'bg-[#EF4444]' : totalDur < 75 ? 'bg-[#1D1D1F]' : 'bg-[#22C55E]'}`;
    }

    // 左窗 5 大部件快捷状态胶囊（低耐久高亮提醒 + 点击直达右侧分类）
    const pillsEl = $('af1GameLeftPartPills');
    const brokenCats = [];
    const criticalCats = [];
    const wornCats = [];
    const freeStockCats = [];
    let buyMissingCost = 0;

    PART_CATEGORIES.forEach(c => {
      const w = Math.round(state.craftLoadout.wear[c.key]);
      if (w < 100) {
        const eqId = state.craftLoadout.equipped[c.key];
        const def = getPartDef(eqId);
        if (w <= 0) brokenCats.push(c.label);
        else if (w < 30) criticalCats.push(c.label);
        else if (w < 60) wornCats.push(c.label);
        if ((state.inventory[eqId] || 0) > 0) {
          freeStockCats.push({ cat: c.key, partId: eqId });
        } else if (def.obtain === 'buy' && def.price > 0) {
          buyMissingCost += def.price;
        }
      }
    });

    if (pillsEl) {
      pillsEl.innerHTML = PART_CATEGORIES.map(c => {
        const w = Math.round(state.craftLoadout.wear[c.key]);
        const active = state.activePartCat === c.key;
        const col = w <= 0 ? 'text-[#B91C1C]' : w < 30 ? 'text-[#DC2626]' : w < 60 ? 'text-[#1D1D1F]' : 'text-[#15803D]';
        const borderCls = active
          ? 'bg-white border-[#1D1D1F]'
          : w <= 0 ? 'bg-[#FEE2E2] border-[#DC2626]'
          : w < 30 ? 'bg-[#FEF2F2] border-[#EF4444]'
          : w < 60 ? 'bg-white border-[#94A3B8]'
          : 'bg-white border-[#E5E7EB] hover:border-[#1D1D1F]';
        return `
          <button type="button" data-af1-jumpcat="${c.key}" class="rounded-[10px] py-1 px-0.5 border transition-colors cursor-pointer ${borderCls}">
            <div class="text-[9px] font-bold text-[#6E6E73]">${c.label}</div>
            <div class="text-[10px] font-black ${col}">${w <= 0 ? '报废' : w + '%'}</div>
          </button>
        `;
      }).join('');
    }

    // 低耐久度与报废提醒横幅（耐久归零前不影响性能；归零直接报废禁止出赛）
    const alertEl = $('af1GameLowWearAlert');
    if (alertEl) {
      if (brokenCats.length > 0) {
        alertEl.className = 'rounded-[12px] px-2.5 py-1.5 text-[10px] font-bold leading-snug bg-[#FEE2E2] text-[#B91C1C] border border-[#EF4444]';
        alertEl.textContent = `[报废] 部件已报废：${brokenCats.join('、')}耐久归零无法使用，请先换新后再发车！`;
      } else if (criticalCats.length > 0) {
        alertEl.className = 'rounded-[12px] px-2.5 py-1.5 text-[10px] font-bold leading-snug bg-[#FEF2F2] text-[#B91C1C] border border-[#FCA5A5]';
        alertEl.textContent = `[预警] 报废预警：${criticalCats.join('、')}低于 30%，赛中归零将直接报废退赛（归零前不影响极速）。`;
      } else if (wornCats.length > 0) {
        alertEl.className = 'rounded-[12px] px-2.5 py-1.5 text-[10px] font-bold leading-snug bg-white text-[#424245] border border-[#CBD5E1]';
        alertEl.textContent = `[提醒] 耐久提醒：${wornCats.join('、')}低于 60%，归零前性能无衰减，建议适时换新。`;
      } else {
        alertEl.className = 'hidden';
      }
    }

    // 若存在已报废 (0%) 部件，禁用「比赛」入口直至换新
    const openPrepBtn = $('af1GameOpenPrepBtn');
    if (openPrepBtn) {
      if (brokenCats.length > 0) {
        openPrepBtn.disabled = true;
        openPrepBtn.textContent = `${brokenCats.join('、')}已报废 · 请先换新`;
      } else {
        openPrepBtn.disabled = false;
        openPrepBtn.textContent = '比赛';
      }
    }
    const enterBtn = $('af1GameEnterRaceBtn');
    if (enterBtn) {
      enterBtn.disabled = brokenCats.length > 0;
      enterBtn.textContent = '进入比赛';
    }

    // 一键批量换新按钮状态
    const batchBtn = $('af1GameBatchReplaceBtn');
    const anyDamagedCount = PART_CATEGORIES.filter(c => Math.round(state.craftLoadout.wear[c.key]) < 100).length;
    if (batchBtn) {
      if (anyDamagedCount === 0) {
        batchBtn.disabled = true;
        batchBtn.className = 'arcade-btn arcade-btn-cream w-full py-1.5 text-[11px] font-extrabold';
        batchBtn.textContent = 'zavaEV1 全机满血状态';
      } else if (freeStockCats.length > 0) {
        batchBtn.disabled = false;
        batchBtn.className = 'arcade-btn arcade-btn-yellow w-full py-1.5 text-[11px] font-extrabold';
        batchBtn.textContent = `一键用库存批量换新 (${freeStockCats.length} 项)`;
      } else if (buyMissingCost > 0) {
        const canBuyAll = state.coins >= buyMissingCost;
        batchBtn.disabled = !canBuyAll;
        batchBtn.className = `arcade-btn ${canBuyAll ? 'arcade-btn-yellow' : 'arcade-btn-cream'} w-full py-1.5 text-[11px] font-extrabold af1-game-tabular`;
        batchBtn.textContent = canBuyAll
          ? `一键购件满血整备 (${buyMissingCost.toLocaleString()} 币)`
          : `备件与资金不足 (需 ${buyMissingCost.toLocaleString()} 币)`;
      } else {
        batchBtn.disabled = true;
        batchBtn.className = 'arcade-btn arcade-btn-cream w-full py-1.5 text-[11px] font-extrabold';
        batchBtn.textContent = '限定受损件请在右侧切换其他备件';
      }
    }

    const today = new Date().toISOString().slice(0, 10);
    const ciBtn = $('af1GameDailyCheckIn');
    if (state.checkedInDate === today) { ciBtn.textContent = '今日已签'; ciBtn.disabled = true; }
    else { ciBtn.textContent = '每日签到'; ciBtn.disabled = false; }

    document.querySelectorAll('.af1-game-cat-btn').forEach(b => {
      b.className = `af1-game-cat-btn arcade-btn py-1.5 px-1 flex-col !rounded-[14px] !gap-0.5 text-[10px] ${b.dataset.af1Cat === state.activePartCat ? 'arcade-btn-yellow' : 'arcade-btn-cream'}`;
    });

    document.querySelectorAll('.af1-game-league-btn').forEach(b => {
      const active = state.selectedLeague === b.dataset.af1League;
      b.className = `af1-game-league-btn arcade-btn py-3 px-2 flex-col !rounded-[18px] !gap-1.5 ${active ? 'arcade-btn-yellow is-selected' : 'arcade-btn-cream'}`;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    document.querySelectorAll('.af1-game-circuit-btn').forEach(b => {
      const active = curCirc.id === b.dataset.af1Circuit;
      b.className = `af1-game-circuit-btn arcade-btn py-2.5 px-1.5 flex-col !rounded-[18px] !gap-1 ${active ? 'arcade-btn-yellow is-selected' : 'arcade-btn-cream'}`;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    document.querySelectorAll('.af1-game-start-comp').forEach(b => {
      const active = state.startCompound === b.dataset.af1Startc;
      b.className = `af1-game-start-comp arcade-btn py-3 !rounded-[16px] ${active ? 'arcade-btn-yellow is-selected' : 'arcade-btn-cream'}`;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    renderPartsCatalog();
    applyLoadoutTo3D();
  }

  // =========================================================================
  // RACE SIMULATION & RULES ENGINE
  // =========================================================================
  function setModalOpen(modalId, open) {
    const el = $(modalId);
    if (!el) return;
    if (open) {
      el.classList.remove('hidden'); el.classList.add('flex');
      document.documentElement.classList.add('af1-game-modal-lock');
    } else {
      el.classList.add('hidden'); el.classList.remove('flex');
      const anyOpen = ['af1GameStandingsModal', 'af1GameLeagueModal', 'af1GamePrepModal']
        .some(id => $(id) && !$(id).classList.contains('hidden'));
      if (!anyOpen) document.documentElement.classList.remove('af1-game-modal-lock');
    }
  }

  function setRadio(msg) { const el = $('af1GameRadioMsg'); if (el) el.textContent = msg; }
  function setLightsBoxVisible(show) {
    const el = $('af1GameLightsBox');
    if (!el) return;
    el.classList.toggle('hidden', !show);
    el.classList.toggle('flex', show);
  }

  function syncTopRaceControls() {
    const ppBtn = $('af1GamePlayPauseBtn');
    const spBtn = $('af1GameSpeedToggleBtn');
    if (ppBtn) {
      const baseYellow = 'arcade-btn arcade-btn-yellow flex-1 px-2.5 py-1 text-[11px] whitespace-nowrap';
      const baseCream = 'arcade-btn arcade-btn-cream flex-1 px-2.5 py-1 text-[11px] whitespace-nowrap';
      if (state.launchWindowOpen) {
        ppBtn.disabled = false;
        ppBtn.textContent = '弹射起步!';
        ppBtn.className = baseYellow;
      } else if (state.phase === 'grid') {
        ppBtn.disabled = false;
        ppBtn.textContent = '▶ 开启比赛';
        ppBtn.className = baseYellow;
      } else if (state.phase === 'lights') {
        ppBtn.disabled = false;
        ppBtn.textContent = '等待熄灯...';
        ppBtn.className = baseCream;
      } else if (state.phase === 'finished') {
        ppBtn.disabled = true;
        ppBtn.textContent = '已完赛';
        ppBtn.className = baseCream;
      } else if (state.paused) {
        ppBtn.disabled = false;
        ppBtn.textContent = '▶ 继续';
        ppBtn.className = baseYellow;
      } else {
        ppBtn.disabled = false;
        ppBtn.textContent = '⏸ 暂停';
        ppBtn.className = baseCream;
      }
    }
    if (spBtn) {
      spBtn.textContent = `${state.simSpeed}X`;
      spBtn.className = `arcade-btn px-3.5 py-1.5 text-xs af1-game-tabular ${state.simSpeed === 2 ? 'arcade-btn-yellow' : 'arcade-btn-cream'}`;
    }
  }

  function setStartLights(count) {
    document.querySelectorAll('#viewAf1Game .af1-game-start-light').forEach((el, idx) => {
      el.className = idx < count
        ? 'af1-game-start-light w-3 h-3 rounded-full bg-[#EF4444] shadow-[0_0_10px_#EF4444]'
        : 'af1-game-start-light w-3 h-3 rounded-full bg-[#3F3F46]';
    });
  }
  function compLabel(c) { return c === 'soft' ? '红标软电' : c === 'hard' ? '白标硬电' : '黄标中电'; }
  function compBoostText(c) { return c === 'soft' ? '108% 爆发' : c === 'hard' ? '95% 长续航' : '100% 均衡'; }
  function compLetter(c) { return c === 'soft' ? 'S' : c === 'hard' ? 'H' : 'M'; }
  function compRingClass(c) {
    return c === 'soft' ? 'af1-game-comp-ring af1-game-comp-soft'
      : c === 'hard' ? 'af1-game-comp-ring af1-game-comp-hard'
      : 'af1-game-comp-ring af1-game-comp-medium';
  }

  function initRaceGrid() {
    rebuildTrackForRound(state.round);
    // 若当前预约换电配方与首发相同，自动预选另一种配方方便一键满足 F1 双配方规则
    if (state.pitSelectedComp === state.startCompound) {
      state.pitSelectedComp = state.startCompound === 'soft' ? 'medium' : 'soft';
    }
    state.playerFinishCountdown = -1;
    state.launchWindowOpen = false;
    if (state.launchWindowTimer) { clearTimeout(state.launchWindowTimer); state.launchWindowTimer = null; }
    // 生成可预判的 3 段式天气预报时间轴（玩家可提前 18 秒布局进站策略）
    const wPool = ['tailwind', 'windshear', 'rain'];
    const stage1 = wPool[Math.floor(Math.random() * wPool.length)];
    const remainPool = wPool.filter(x => x !== stage1);
    const stage2 = Math.random() < 0.5 ? 'clear' : remainPool[Math.floor(Math.random() * remainPool.length)];
    state.weatherSchedule = [
      { type: 'clear',  startAt: 0 },
      { type: stage1,   startAt: 18 },
      { type: stage2,   startAt: 36 }
    ];
    state.raceElapsed = 0;
    state.weatherStageIdx = 0;
    state.weatherType = 'clear';

    // 自动匹配本场 1v1 宿敌对手（积分榜上紧咬 zava 的竞争车队）
    const aiStandings = PILOT_ROSTER.filter(x => !x.isPlayer)
      .sort((a, b) => Math.abs((state.seasonPoints[a.id] || 0) - (state.seasonPoints.p0 || 0)) - Math.abs((state.seasonPoints[b.id] || 0) - (state.seasonPoints.p0 || 0)));
    state.rivalPilotId = aiStandings[0] ? aiStandings[0].id : 'p2';
    const rivalCfg = PILOT_ROSTER.find(x => x.id === state.rivalPilotId);
    if ($('af1GameRivalNameTop') && rivalCfg) $('af1GameRivalNameTop').textContent = rivalCfg.short;
    updateWeatherBadgeUI();
    const ordered = [...PILOT_ROSTER];
    if (state.round > 1) {
      ordered.sort((a, b) => (state.seasonPoints[b.id] || 0) - (state.seasonPoints[a.id] || 0));
    }
    state.phase = 'grid';
    state.safetyDroneActive = false;
    state.pitReleaseQueue = [];
    state.pitExitOccupantId = null;
    state.pitReleaseSeq = 0;
    state.safetyDroneTimer = 0;
    state.fastestLapTime = 999;
    state.fastestLapPilotId = null;
    state.finishCounter = 0;

    state.pilots = ordered.map((cfg, gridIdx) => {
      const startComp = cfg.isPlayer ? state.startCompound : (gridIdx % 3 === 0 ? 'soft' : gridIdx % 3 === 1 ? 'medium' : 'hard');
      const wear = cfg.isPlayer ? { ...state.craftLoadout.wear } : { body: 100, rotor: 100, drive: 100, battery: 100, aero: 100, thrust: 100 };
      return {
        ...cfg,
        color: cfg.badgeColor,
        baseTopSpeed: cfg.isPlayer ? getCraftBaseTopSpeed() : 288 * cfg.skill * getLeagueConfig().aiMult,
        gridPos: gridIdx + 1,
        rank: gridIdx + 1,
        lap: 1,
        progress: (1.0 - 0.015 - gridIdx * 0.008) % 1,
        totalDistance: -0.015 - gridIdx * 0.008,
        laneOffset: (gridIdx % 2 === 0 ? -7.5 : 7.5),
        targetLane: (gridIdx % 2 === 0 ? -7.5 : 7.5),
        laneVel: 0,
        avoidAltOffset: 0,
        isAvoiding: false,
        avoidTimer: 0,
        rollAngle: 0,
        trackLimitWarns: 0,
        penaltyTimer: 0,
        offTrackCooldown: 0,
        collisionFlash: 0,
        launchBoostTimer: 0,
        speedKmh: 0,
        pace: 'std',
        altitude: 2,
        currentAltVisual: 2,
        compound: startComp,
        usedCompounds: new Set([startComp]),
        battery: 100,
        wear,
        powerUnit: 100,
        wakeState: 'clean',
        isBraking: false,
        pitRequested: false,
        pitNextComp: state.pitSelectedComp,
        inPit: false,
        pitPhase: 'none',
        pitProgress: 0,
        pitSubProgress: 0,
        pitReleaseRank: 0,
        pitDockBlend: 0,
        pitBoxU: 0.22 + (PILOT_ROSTER.findIndex(r => r.id === cfg.id) / (PILOT_ROSTER.length - 1)) * 0.56,
        pitTimer: 0,
        dnf: false,
        finished: false,
        finishOrder: 0,
        finishTime: 0,
        lapStartTime: 0,
        bestLap: 999,
        aiDecisionTimer: 1 + Math.random() * 2
      };
    });

    const curCirc = getCurrentCircuit();
    $('af1GameRoundBadge').textContent = curCirc.name;
    
    $('af1GameLapCounter').textContent = '1';
    state.paused = false;
    setStartLights(0);
    setLightsBoxVisible(true);
    syncTopRaceControls();
    applyLoadoutTo3D();
    syncPlayerCardUI();
    renderTimingTower();
  }

  function triggerLaunchBoost() {
    if (!state.launchWindowOpen || state.phase !== 'racing') return;
    const reactionSec = Math.max(0.08, (performance.now() - state.launchWindowStartMs) / 1000);
    state.launchWindowOpen = false;
    if (state.launchWindowTimer) { clearTimeout(state.launchWindowTimer); state.launchWindowTimer = null; }
    setLightsBoxVisible(false);
    const p0 = state.pilots.find(p => p.id === 'p0');
    if (p0 && !p0.dnf) {
      p0.launchBoostTimer = 3.6;
      p0.speedKmh = Math.max(p0.speedKmh, 135);
    }
    AudioFX.perfectLaunch();
    syncTopRaceControls();
    setRadio(`完美弹射起步！反应耗时 ${reactionSec.toFixed(2)}s，zavaEV1 瞬间爆发额外推力抢占先机！`);
  }

  function startFiveLightsSequence() {
    if (state.launchWindowOpen) { triggerLaunchBoost(); return; }
    if (state.phase === 'lights') {
      setRadio('红灯尚未熄灭！请紧盯赛道上方五盏红灯，熄灭瞬间再点击或按空格键弹射起步！');
      return;
    }
    if (state.phase !== 'grid') return;
    state.phase = 'lights';
    state.paused = false;
    setLightsBoxVisible(true);
    setStartLights(0);
    syncTopRaceControls();
    setRadio('五盏红灯依次点亮——红灯熄灭瞬间点击「弹射起步!」或按空格键可触发起步爆发！');

    let lit = 0;
    const timer = setInterval(() => {
      lit++;
      setStartLights(lit);
      AudioFX.redLight();
      if (lit >= 5) {
        clearInterval(timer);
        setTimeout(() => {
          if (state.viewMode !== 'race' || state.phase !== 'lights') return;
          setStartLights(0);
          AudioFX.lightsOut();
          state.phase = 'racing';
          state.launchWindowOpen = true;
          state.launchWindowStartMs = performance.now();
          const nowSec = performance.now() / 1000;
          state.pilots.forEach(p => { p.lapStartTime = nowSec; });
          syncTopRaceControls();
          setRadio('红灯熄灭！立刻点击「弹射起步!」或按空格键爆发冲刺！');

          state.launchWindowTimer = setTimeout(() => {
            state.launchWindowOpen = false;
            setLightsBoxVisible(false);
            syncTopRaceControls();
          }, 950);
        }, 600 + Math.random() * 450);
      }
    }, 420);
  }

  function deploySafetyDrone(reasonText) {
    if (state.safetyDroneActive || state.phase !== 'racing') return;
    state.safetyDroneActive = true;
    state.safetyDroneTimer = 14;
    const leader = state.pilots.find(p => !p.dnf && !p.finished) || state.pilots[0];
    state.safetyDroneProgress = (leader.progress + 0.035) % 1;
    AudioFX.scAlert();
    
    setRadio(`黄旗警告！${reasonText} 安全无人机已出动压速 50%，右侧可直接一键预约进站换电！`);
  }

  function isBrakingSegment(u) {
    return getCurrentCircuit().brakingZones.some(([a, b]) => u > a && u < b);
  }
  function isDrsSegment(u) {
    return getCurrentCircuit().drsZones.some(([a, b]) => u > a && u < b);
  }

  function weatherIconSVG(type, size = 18) {
    if (type === 'rain') {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#334155" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="雨"><path d="M16 13a4 4 0 0 0 0-8h-1.26A6 6 0 1 0 5 13h11z" fill="#E2E8F0"/><line x1="8" y1="16" x2="7" y2="20" stroke="#0284C7"/><line x1="12" y1="16" x2="11" y2="20" stroke="#0284C7"/><line x1="16" y1="16" x2="15" y2="20" stroke="#0284C7"/></svg>`;
    }
    if (type === 'windshear') {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#B45309" stroke-width="2.1" stroke-linecap="round" aria-label="风切变"><path d="M3 8h13a3 3 0 1 0-3-3"/><path d="M3 12h16a2.5 2.5 0 1 1-2.5 2.5"/><path d="M3 16h9a2 2 0 1 1-2 2"/></svg>`;
    }
    if (type === 'tailwind') {
      return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#0284C7" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-label="阵风"><path d="M4 9h11l-2.5-2.5"/><path d="M4 15h14l-2.5 2.5"/><line x1="4" y1="12" x2="20" y2="12"/></svg>`;
    }
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#CA8A04" stroke-width="2" stroke-linecap="round" aria-label="晴"><circle cx="12" cy="12" r="4.5" fill="#FEF08A"/><line x1="12" y1="2.5" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="21.5"/><line x1="4.9" y1="4.9" x2="6.7" y2="6.7"/><line x1="17.3" y1="17.3" x2="19.1" y2="19.1"/><line x1="2.5" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="21.5" y2="12"/><line x1="4.9" y1="19.1" x2="6.7" y2="17.3"/><line x1="17.3" y1="6.7" x2="19.1" y2="4.9"/></svg>`;
  }

  function updateWeatherBadgeUI() {
    const box = $('af1GameWeatherIconBox');
    if (!box) return;
    const cur = state.weatherType;
    const nextStage = state.weatherSchedule[state.weatherStageIdx + 1];
    const key = [cur, nextStage?.type, Math.ceil((nextStage?.startAt || 0)-state.raceElapsed)].join('-');
    if (box.dataset.forecast === key) return;
    box.dataset.forecast = key;
    if (nextStage) {
      const secsLeft = Math.max(0, Math.ceil(nextStage.startAt - state.raceElapsed));
      box.innerHTML = `${weatherIconSVG(cur, 19)}<span class="text-[10px] font-bold text-[#94A3B8]">→</span>${weatherIconSVG(nextStage.type, 15)}<span class="text-[10px] font-extrabold text-[#424245]">${secsLeft}s</span>`;
    } else {
      box.innerHTML = weatherIconSVG(cur, 19);
    }
  }

  function showLapBanner(msg) {
    const el = $('af1GameLapBanner');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (state.lapBannerTimer) clearTimeout(state.lapBannerTimer);
    state.lapBannerTimer = setTimeout(() => { el.classList.add('hidden'); }, 3200);
  }

  function lockPilotFinish(p) {
    if (p.finished) return;
    p.finished = true;
    state.finishCounter++;
    p.finishOrder = state.finishCounter;
    p.finishTime = state.raceElapsed;
    p.rank = p.finishOrder;
    if (p.isPlayer) {
      state.playerFinishCountdown = 2.0;
      const ruleNote = p.usedCompounds.size >= 2 ? '双配方规则达标' : '未满足双配方规则（将罚时 +20s）';
      setRadio(`格子旗挥动！${p.name} 冲线锁榜 P${p.finishOrder}（${ruleNote}），2 秒后自动快速结算全场！`);
    }
  }

  function updateSimulation(dt) {
    if (state.viewMode !== 'race' || state.phase !== 'racing' || state.paused) return;
    const simDt = dt * state.simSpeed;
    state.raceElapsed += simDt;
    // 可预判的 3 段式天气预报时间轴推进
    const nextWeatherStage = state.weatherSchedule[state.weatherStageIdx + 1];
    if (nextWeatherStage && state.raceElapsed >= nextWeatherStage.startAt) {
      state.weatherStageIdx++;
      state.weatherType = nextWeatherStage.type;
      AudioFX.weatherAlert();
      if (state.weatherType === 'tailwind') setRadio('气象播报：顺风阵风如期抵达！全员极速 +14 km/h 且耗电降低 15%。');
      else if (state.weatherType === 'windshear') setRadio('气象警告：侧向风切变抵达赛道！抗风修正功耗 +20%，注意电量！');
      else if (state.weatherType === 'rain') setRadio('气象播报：低空急雨降临！湿空气阻力 -12 km/h，电池散热更佳。');
      else setRadio('气象播报：赛场恢复晴朗微风状态。');
    }
    updateWeatherBadgeUI();
    const nowSec = performance.now() / 1000;

    if (state.safetyDroneActive) {
      state.safetyDroneTimer -= simDt;
      state.safetyDroneProgress = (state.safetyDroneProgress + 0.022 * simDt) % 1;
      if (state.safetyDroneTimer <= 0) {
        state.safetyDroneActive = false;
        
        setRadio('安全无人机已撤离！绿旗重开！');
      }
    }

    for (let i = 0; i < state.pilots.length; i++) {
      const p = state.pilots[i];
      if (p.dnf || p.finished) { p.speedKmh = Math.max(0, p.speedKmh - 120 * simDt); continue; }

      p.altitude = isDrsSegment(p.progress) ? 3 : isBrakingSegment(p.progress) ? 1 : 2;
      p.currentAltVisual += (p.altitude - p.currentAltVisual) * Math.min(1, simDt * 4.5);

      if (p.inPit) {
        if (p.pitPhase === 'entry') {
          // 阶段 1：沿黄色半透明玻璃「维修进入赛道」减速驶入黄色可降落范围
          p.speedKmh += (65 - p.speedKmh) * Math.min(1, simDt * 5.0);
          p.pitProgress += 0.42 * simDt;
          if (p.pitProgress >= 1.0) {
            p.pitProgress = 1.0;
            p.pitSubProgress = 0;
            p.pitPhase = 'approach';
            if (p.isPlayer) {
              setRadio(`${p.name} 已进入黄色可降落环区，正等距飞往 zava 正方体维修站降落...`);
              syncPlayerCardUI();
            }
          }
        } else if (p.pitPhase === 'approach') {
          // 阶段 2：在黄色圈内平稳飞往并降落至自家正方体维修站
          p.speedKmh += (32 - p.speedKmh) * Math.min(1, simDt * 6.0);
          p.pitSubProgress = (p.pitSubProgress || 0) + 0.85 * simDt;
          if (p.pitSubProgress >= 1.0) {
            p.pitSubProgress = 1.0;
            p.pitPhase = 'service';
            p.pitTimer = p.isPlayer ? 2.2 : (2.05 + (1 - (p.skill || 0.9)) * 2.2);
            p.speedKmh = 0;
            if (p.isPlayer) {
              setRadio(`${p.name} 已降落至 zava 维修站！正在执行 ${p.pitTimer.toFixed(1)}s 维修与换电作业...`);
              syncPlayerCardUI();
            }
          }
        } else if (p.pitPhase === 'service') {
          // 阶段 3：在自家正方体维修站内维修换电，先完成者优先获得官方放飞许可
          p.speedKmh = 0;
          p.pitTimer -= simDt;
          p.battery = Math.min(100, p.battery + (100 / 2.2) * simDt);
          if (p.pitTimer <= 0) {
            p.compound = p.pitNextComp;
            p.usedCompounds.add(p.compound);
            p.battery = 100;
            p.powerUnit = Math.min(100, p.powerUnit + 35);
            p.pitPhase = 'release_wait';
            if (!state.pitReleaseQueue.includes(p.id)) {
              state.pitReleaseQueue.push(p.id);
              state.pitReleaseSeq = (state.pitReleaseSeq || 0) + 1;
              p.pitReleaseRank = state.pitReleaseSeq;
            }
            AudioFX.pitGun();
            if (p.isPlayer) {
              const qPos = state.pitReleaseQueue.indexOf(p.id) + 1;
              if (state.pitExitOccupantId && state.pitExitOccupantId !== p.id) {
                setRadio(`${p.name} 维修完成（${compLabel(p.compound)}）！单向蓝色离开通道被占用，正排队等待官方放飞许可（顺位 #${qPos}）...`);
              } else {
                setRadio(`${p.name} 维修完成（${compLabel(p.compound)}）！已申请官方放飞许可，准备起飞切入中心蓝色通道！`);
              }
              syncPlayerCardUI();
            }
          }
        } else if (p.pitPhase === 'release_wait') {
          // 阶段 4：官方放飞许可队列（严格保证蓝色离开赛道单向单机通行，谁先修完谁先放飞）
          p.speedKmh = 0;
          const isFirstInQueue = state.pitReleaseQueue.length > 0 && state.pitReleaseQueue[0] === p.id;
          const exitTunnelFree = !state.pitExitOccupantId || state.pitExitOccupantId === p.id;
          if (isFirstInQueue && exitTunnelFree) {
            state.pitReleaseQueue.shift();
            state.pitExitOccupantId = p.id;
            p.pitPhase = 'exit_funnel';
            p.pitSubProgress = 0;
            if (p.isPlayer) {
              setRadio(`官方放飞许可已下达（放飞序位 #${p.pitReleaseRank}）！${p.name} 起飞切入中心蓝色通道入口！`);
              syncPlayerCardUI();
            }
          }
        } else if (p.pitPhase === 'exit_funnel') {
          // 阶段 5：获得放飞许可后，从正方体维修站起飞并切入中心蓝色虚线圈入口
          p.speedKmh += (75 - p.speedKmh) * Math.min(1, simDt * 5.0);
          p.pitSubProgress = (p.pitSubProgress || 0) + 1.15 * simDt;
          if (p.pitSubProgress >= 1.0) {
            p.pitSubProgress = 1.0;
            p.pitProgress = 0;
            p.pitPhase = 'exit';
            if (p.isPlayer) {
              setRadio(`${p.name} 已进入蓝色半透明离开隧道，向下俯冲后加速爬升返回主赛道！`);
              syncPlayerCardUI();
            }
          }
        } else {
          // 阶段 6：单机沿蓝色半透明玻璃「维修离开赛道」向下潜行再向上加速，精确汇入主赛道 (u=0.03)
          p.speedKmh += (135 - p.speedKmh) * Math.min(1, simDt * 3.8);
          p.pitProgress += 0.38 * simDt;
          if (p.pitProgress >= 0.92 && state.pitExitOccupantId === p.id) {
            state.pitExitOccupantId = null;
          }
          if (p.pitProgress >= 1.0) {
            if (state.pitExitOccupantId === p.id) state.pitExitOccupantId = null;
            p.inPit = false;
            p.pitPhase = 'none';
            p.pitRequested = false;
            p.pitProgress = 0;
            p.pitSubProgress = 0;
            p.pitDockBlend = 0;
            // 无缝衔接：pitExitCurve 末端精确落在主赛道 u = 0.03，同步推进圈数与总里程
            const deltaAlongTrack = (1.0 - p.progress) + 0.03;
            p.progress = 0.03;
            p.totalDistance += deltaAlongTrack;
            p.laneOffset = 0;
            p.targetLane = 0;
            p.laneVel = 0;
            if (p.lap >= state.totalLaps) lockPilotFinish(p);
            else p.lap++;
            p.lapStartTime = nowSec;
            if (p.isPlayer) syncPlayerCardUI();
          }
        }
        continue;
      }

      if (p.pace === 'attack') {
        p.powerUnit = Math.max(0, p.powerUnit - 9.5 * simDt);
        if (p.powerUnit <= 0.1) { p.pace = 'std'; if (p.isPlayer) setRadio(`${p.name} 动力单元耗尽，已自动切回均衡模式回能。`); }
      } else if (p.pace === 'std') p.powerUnit = Math.min(100, p.powerUnit + 3.8 * simDt);
      else p.powerUnit = Math.min(100, p.powerUnit + 9.2 * simDt);

      if (!p.isPlayer) {
        p.aiDecisionTimer -= simDt;
        if (p.aiDecisionTimer <= 0) {
          p.aiDecisionTimer = 2.0 + Math.random() * 2.5;
          const mustPitForRule = (p.usedCompounds.size < 2 && p.lap >= state.totalLaps - 1);
          if ((p.battery < 28 || mustPitForRule) && p.lap < state.totalLaps && !p.pitRequested) {
            p.pitRequested = true;
            p.pitNextComp = p.compound === 'soft' ? 'medium' : (p.compound === 'medium' ? 'soft' : 'medium');
          }
          if (p.powerUnit < 20 || p.battery < 30) p.pace = 'eco';
          else if (p.powerUnit > 65 && p.lap >= state.totalLaps - 1) p.pace = 'attack';
          else p.pace = 'std';
        }
      }

      p.wakeState = 'clean';
      for (let j = 0; j < state.pilots.length; j++) {
        if (i === j) continue;
        const other = state.pilots[j];
        if (other.dnf || other.inPit || other.finished) continue;
        const distGap = other.totalDistance - p.totalDistance;
        if (distGap > 0.008 && distGap < 0.042) { p.wakeState = (p.altitude - other.altitude >= 0) ? 'slipstream' : 'downwash'; break; }
      }

      const brakingZone = isBrakingSegment(p.progress);
      const drsZone = isDrsSegment(p.progress);
      p.isBraking = brakingZone && !state.safetyDroneActive;

      const paceMult = p.pace === 'attack' ? 1.09 : p.pace === 'eco' ? 0.90 : 1.0;
      const compMult = p.compound === 'soft' ? 1.08 : p.compound === 'hard' ? 0.95 : 1.0;
      const softSagMult = (p.compound === 'soft' && p.battery < 25) ? 0.88 : 1.0;
      // 耐久度归零前不影响飞行器任何竞赛性能；一旦任一部件降为 0 则直接报废无法使用
      const healthMult = 1.0;
      const curCircuit = getCurrentCircuit();
      const cornerMult = brakingZone ? curCircuit.cornerDrag : (drsZone ? 1.06 * curCircuit.straightBias : 0.96 * curCircuit.straightBias);
      const wakeAdd = p.wakeState === 'slipstream' ? 24 : p.wakeState === 'downwash' ? -18 : 0;

      // 三维主动防撞规避系统：提前预判邻近赛机，提升功耗执行横向/高度层立体闪避，极大避免碰撞
      let evadeForceX = 0;
      let evadeForceY = 0;
      let threatCount = 0;
      let nearestAhead = null;

      for (let j = 0; j < state.pilots.length; j++) {
        if (i === j) continue;
        const other = state.pilots[j];
        if (other.dnf || other.inPit || other.finished) continue;

        const dDist = other.totalDistance - p.totalDistance;
        const dLat  = other.laneOffset - p.laneOffset;
        const dAlt  = other.currentAltVisual - p.currentAltVisual;

        // 提前预判超车航道（前方 0.046 圈内有较慢赛机）
        if (dDist > 0.002 && dDist < 0.046 && Math.abs(dLat) < 6.2 && p.speedKmh > other.speedKmh - 5) {
          if (!nearestAhead || dDist < (nearestAhead.totalDistance - p.totalDistance)) {
            nearestAhead = other;
          }
        }

        // 主动防撞安全气泡检测（提前斥离，横向 + 垂直高度错层避让）
        if (Math.abs(dDist) < 0.015 && Math.abs(dLat) < 6.8 && Math.abs(dAlt) < 1.25) {
          threatCount++;
          const prox = 1 - Math.max(Math.abs(dDist) / 0.015, Math.abs(dLat) / 6.8);
          const awayX = dLat >= 0 ? -1 : 1;
          const awayY = dAlt >= 0 ? -1 : 1;
          evadeForceX += awayX * (9.5 + prox * 14.0);
          evadeForceY += awayY * (0.75 + prox * 0.65);
        }

        // 仅在极端被完全夹死的情况下才会发生罕见擦碰
        if (Math.abs(dDist) < 0.0024 && Math.abs(dLat) < 2.1 && Math.abs(dAlt) < 0.52) {
          const pushDir = dLat >= 0 ? -1 : 1;
          p.laneVel += pushDir * 14.0 * simDt;
          other.laneVel -= pushDir * 14.0 * simDt;
          p.speedKmh *= (1 - 0.08 * simDt * 10);
          p.wear.body = Math.max(0, p.wear.body - 0.35 * simDt);
          if (p.isPlayer && p.collisionFlash <= 0) {
            p.collisionFlash = 2.8;
            AudioFX.scAlert();
            setRadio(`极限避让擦碰！${p.name} 与 ${other.name} 间距过近发生轻微刮擦，飞控已紧急拉离。`);
          }
        }
      }

      if (threatCount > 0) {
        p.isAvoiding = true;
        p.avoidTimer = 0.65;
        // 大幅闪避时可能为了躲开多机包夹而被迫切出虚拟赛道管桶外沿
        p.targetLane = Math.max(-21.5, Math.min(21.5, p.laneOffset + evadeForceX * 0.42));
        p.avoidAltOffset = Math.max(-1.05, Math.min(1.05, p.avoidAltOffset + evadeForceY * simDt * 2.4));
      } else {
        if (p.avoidTimer > 0) p.avoidTimer = Math.max(0, p.avoidTimer - simDt);
        p.isAvoiding = p.avoidTimer > 0;
        p.avoidAltOffset += (0 - p.avoidAltOffset) * Math.min(1, simDt * 1.8);
        if (nearestAhead) {
          // 优先选择管桶内宽敞一侧并排超车，并略微错开垂直高度层
          const openSide = nearestAhead.laneOffset >= 0 ? -9.2 : 9.2;
          p.targetLane += (openSide - p.targetLane) * Math.min(1, simDt * 3.6);
          const altSep = nearestAhead.currentAltVisual > 2.0 ? -0.55 : 0.55;
          p.avoidAltOffset += (altSep - p.avoidAltOffset) * Math.min(1, simDt * 2.2);
        } else {
          const idealLane = Math.sin(p.progress * Math.PI * 6) * 5.0;
          p.targetLane += (idealLane - p.targetLane) * Math.min(1, simDt * 1.8);
        }
      }

      // 将主动避让高度错层叠加进视觉飞行高度
      p.currentAltVisual = Math.max(0.85, Math.min(3.35, p.currentAltVisual + p.avoidAltOffset * simDt * 2.6));

      // 高响应横向矢量机动（避让时提升姿态响应速率）
      const steerGain = p.isAvoiding ? 7.8 : 4.2;
      p.laneVel += (p.targetLane - p.laneOffset) * steerGain * simDt;
      p.laneVel *= Math.max(0, 1 - 4.8 * simDt);
      p.laneOffset += p.laneVel * simDt;
      if (p.collisionFlash > 0) p.collisionFlash = Math.max(0, p.collisionFlash - simDt);
      if (p.offTrackCooldown > 0) p.offTrackCooldown = Math.max(0, p.offTrackCooldown - simDt);

      // 主动避让期间飞控提高瞬时功耗（额外耗电与动力单元微耗）
      if (p.isAvoiding) {
        p.battery = Math.max(0, p.battery - 0.52 * simDt);
        p.powerUnit = Math.max(0, p.powerUnit - 2.6 * simDt);
      }

      // 虚拟赛道边界检测：不与赛道发生物理碰撞，但因大幅闪避或抄近道飞出虚拟管桶外（|lateral| > 11.4）将触发赛道边界警告/罚时
      const lateralWorld = Math.abs(p.laneOffset * (0.68 * TRACK_XZ_SCALE));
      if (lateralWorld > (11.4 * TRACK_XZ_SCALE) && p.offTrackCooldown <= 0) {
        p.offTrackCooldown = 3.6;
        p.trackLimitWarns++;
        const reasonStr = p.isAvoiding ? '规避动作过大冲出虚拟赛道边界' : '利用虚拟赛道外空间获利';
        if (p.trackLimitWarns >= 2) {
          p.penaltyTimer = 3.2;
          p.trackLimitWarns = 0;
          if (p.isPlayer) {
            AudioFX.scAlert();
            setRadio(`赛会罚时！${p.name} 因${reasonStr}，触发 3 秒动力限制处罚！`);
          }
        } else if (p.isPlayer) {
          setRadio(`赛道边界警告 (1/2)：${p.name} ${reasonStr}，再次越界将触发罚时！`);
        }
      }

      let penaltyMult = 1.0;
      if (p.penaltyTimer > 0) {
        p.penaltyTimer = Math.max(0, p.penaltyTimer - simDt);
        penaltyMult = 0.78;
      }

      let weatherSpeedAdd = 0;
      if (state.weatherType === 'tailwind') weatherSpeedAdd = 14;
      else if (state.weatherType === 'rain') weatherSpeedAdd = -12;
      else if (state.weatherType === 'windshear') {
        p.laneVel += Math.sin(state.raceElapsed * 3.1 + i) * 3.2 * simDt;
      }
      let launchAdd = 0;
      if ((p.launchBoostTimer || 0) > 0) {
        p.launchBoostTimer = Math.max(0, p.launchBoostTimer - simDt);
        launchAdd = 24;
      }

      let targetKmh = (p.baseTopSpeed * paceMult * compMult * softSagMult * healthMult * cornerMult * penaltyMult) + wakeAdd + weatherSpeedAdd + launchAdd;
      if (state.safetyDroneActive) targetKmh = Math.min(targetKmh, 135);
      p.speedKmh += (targetKmh - p.speedKmh) * Math.min(1, simDt * (p.isBraking ? 4.8 : 2.8));

      const prevProg = p.progress;
      const progressDelta = (p.speedKmh / 6200) * simDt;
      p.progress = (p.progress + progressDelta) % 1;
      p.totalDistance += progressDelta;

      if (p.pitRequested && prevProg < 0.84 && p.progress >= 0.84) {
        p.inPit = true;
        p.pitPhase = 'entry';
        p.pitProgress = 0;
        p.pitDockBlend = 0;
        p.progress = 0.84;
        p.pitSubProgress = 0;
        if (p.isPlayer) setRadio(`${p.name} 已切入黄色「维修进入赛道」，正沿玻璃通道驶向环形维修区...`);
        continue;
      }

      if (prevProg > 0.85 && p.progress < 0.15 && p.totalDistance > 0.5) {
        const lapDuration = (nowSec - p.lapStartTime) * state.simSpeed;
        p.lapStartTime = nowSec;
        if (lapDuration > 8 && lapDuration < p.bestLap) {
          p.bestLap = lapDuration;
          const isOverallFL = lapDuration < state.fastestLapTime;
          if (isOverallFL) { state.fastestLapTime = lapDuration; state.fastestLapPilotId = p.id; }
          if (p.isPlayer) {
            showLapBanner(isOverallFL
              ? `★ zavaEV1 刷新全场最快单圈 ${lapDuration.toFixed(2)}s！`
              : `★ zavaEV1 刷新个人最佳单圈 ${lapDuration.toFixed(2)}s`);
          }
        }
        if (p.lap >= state.totalLaps) lockPilotFinish(p); else p.lap++;
      }

      const compDrain = p.compound === 'soft' ? 1.48 : p.compound === 'hard' ? 0.72 : 1.02;
      const paceDrain = p.pace === 'attack' ? 1.38 : p.pace === 'eco' ? 0.65 : 1.0;
      const scDrainMult = state.safetyDroneActive ? 0.35 : 1.0;
      const weatherDrainMult = state.weatherType === 'windshear' ? 1.20 : state.weatherType === 'tailwind' ? 0.85 : state.weatherType === 'rain' ? 0.92 : 1.0;
      p.battery = Math.max(0, p.battery - compDrain * paceDrain * scDrainMult * weatherDrainMult * 1.15 * simDt);

      const wearMult = (p.pace === 'attack' ? 1.4 : p.pace === 'eco' ? 0.65 : 1.0) * scDrainMult;
      p.wear.body     = Math.max(0, p.wear.body     - 0.12 * wearMult * simDt);
      p.wear.rotor    = Math.max(0, p.wear.rotor    - (p.wakeState === 'downwash' ? 0.65 : 0.18) * wearMult * simDt);
      p.wear.drive    = Math.max(0, p.wear.drive    - (p.pace === 'attack' ? 0.32 : 0.15) * wearMult * simDt);
      p.wear.battery  = Math.max(0, p.wear.battery  - 0.18 * compDrain * wearMult * simDt);
      p.wear.aero     = Math.max(0, p.wear.aero     - (p.isBraking ? 0.45 : 0.14) * wearMult * simDt);
      p.wear.thrust   = Math.max(0, p.wear.thrust   - (p.isBraking ? 0.48 : 0.16) * wearMult * simDt);

      const brokenCat = PART_CATEGORIES.find(c => p.wear[c.key] <= 0);
      if (p.battery <= 0 || brokenCat) {
        p.dnf = true; p.speedKmh = 0;
        const dnfReason = p.battery <= 0 ? '电量耗尽' : `${brokenCat.label}耐久归零报废`;
        deploySafetyDrone(`${p.name} 因${dnfReason}退赛！`);
        if (p.isPlayer && state.playerFinishCountdown < 0) state.playerFinishCountdown = 2.5;
      }
    }

    const ranked = [...state.pilots].sort((a, b) => {
      if (a.dnf && !b.dnf) return 1;
      if (!a.dnf && b.dnf) return -1;
      if (a.finished && b.finished) return a.finishOrder - b.finishOrder;
      if (a.finished && !b.finished) return -1;
      if (!a.finished && b.finished) return 1;
      return b.totalDistance - a.totalDistance;
    });
    ranked.forEach((p, idx) => { p.rank = idx + 1; });



    if (ranked[0]) $('af1GameLapCounter').textContent = String(Math.min(state.totalLaps, ranked[0].lap));
    if (state.playerFinishCountdown > 0) {
      state.playerFinishCountdown -= dt;
      if (state.playerFinishCountdown <= 0) {
        // 自动推演仍在赛道的剩余 AI 赛机完赛时间并锁榜，告别漫长等待
        const remaining = state.pilots
          .filter(x => !x.finished && !x.dnf)
          .sort((a, b) => b.totalDistance - a.totalDistance);
        remaining.forEach((ai, rIdx) => {
          ai.finished = true;
          state.finishCounter++;
          ai.finishOrder = state.finishCounter;
          const remLaps = Math.max(0.05, state.totalLaps - Math.max(0, ai.totalDistance));
          ai.finishTime = state.raceElapsed + remLaps * 22 + rIdx * 0.4;
          // 若 AI 仍在最后一圈且已预约进站，视作合规完赛
          if (ai.pitRequested) ai.usedCompounds.add(ai.pitNextComp || 'medium');
        });
      }
    }
    if (state.pilots.every(p => p.finished || p.dnf)) finishRaceAndScore();
  }

  function finishRaceAndScore() {
    if (state.phase === 'finished') return;
    state.phase = 'finished';
    state.playerFinishCountdown = -1;
    state.racesCompleted++;
    
    AudioFX.checkeredFlag();
    setLightsBoxVisible(false);
    syncTopRaceControls();

    // 执行 F1 强制双配方规则核验：完赛但仅用过 1 种电池配方者，施加 +20 秒赛后罚时并重排最终成绩
    state.pilots.forEach(p => {
      p.compoundPenalty = false;
      if (!p.dnf && p.usedCompounds && p.usedCompounds.size < 2) {
        p.compoundPenalty = true;
        p.finishTime = (p.finishTime || state.raceElapsed) + 20.0;
      }
    });

    const ranked = [...state.pilots].sort((a, b) => {
      if (a.dnf && !b.dnf) return 1;
      if (!a.dnf && b.dnf) return -1;
      if (a.dnf && b.dnf) return b.totalDistance - a.totalDistance;
      return (a.finishTime || 9999) - (b.finishTime || 9999);
    });
    ranked.forEach((p, idx) => { p.rank = idx + 1; });

    let p0EarnedPts = 0;
    let p0HasFL = false;
    ranked.forEach((p, idx) => {
      if (p.dnf) return;
      let pts = F1_POINTS[idx] || 0;
      if (p.id === state.fastestLapPilotId && idx < 8) {
        pts += 1;
        if (p.isPlayer) p0HasFL = true;
      }
      state.seasonPoints[p.id] = (state.seasonPoints[p.id] || 0) + pts;
      if (p.isPlayer) p0EarnedPts = pts;
    });

    const p0 = state.pilots.find(p => p.id === 'p0');
    if (p0 && !p0.dnf && p0.rank === 1) state.winsCount++;

    // 回写 6 大部件赛后寿命至机库持久化档案
    if (p0) {
      state.craftLoadout.wear = {
        body:    Math.round(p0.wear.body),
        rotor:   Math.round(p0.wear.rotor),
        drive:   Math.round(p0.wear.drive),
        battery: Math.round(p0.wear.battery),
        aero:    Math.round(p0.wear.aero),
        thrust:  Math.round(p0.wear.thrust)
      };
    }

    const rivalP = state.pilots.find(p => p.id === state.rivalPilotId);
    const beatRival = !!(p0 && !p0.dnf && (!rivalP || rivalP.dnf || p0.rank < rivalP.rank));
    const rivalBonus = beatRival ? 500 : 0;
    const podiumBonus = (p0 && !p0.dnf && p0.rank <= 3) ? 2000 : 0;
    const basePrize = Math.round((1200 + (p0 && !p0.dnf ? Math.max(0, (12 - p0.rank) * 200) : 0)) * getLeagueConfig().prizeMult);
    const totalEarned = basePrize + podiumBonus + rivalBonus;
    state.coins += totalEarned;

    renderTimingTower();
    syncPlayerCardUI();
    savePersistentState(false);

    const banner = $('af1GameSponsorBanner');
    banner.classList.remove('hidden');
    const rivalNote = beatRival && rivalP ? ` 击败宿敌 ${rivalP.short}(+500币) ·` : '';
    const compPenaltyNote = p0 && p0.compoundPenalty
      ? ' 未满足双配方规则（已加罚 +20 秒）· '
      : ' 已满足双配方规则 · ';
    banner.textContent = podiumBonus > 0
      ? `领奖台悬赏达成！${compPenaltyNote}${rivalNote} 本站入账奖金 +${totalEarned.toLocaleString()} 币（机库右侧可领限定件）`
      : `本站完赛结算（${getCurrentCircuit().name}）：${compPenaltyNote}${rivalNote} 入账奖金 +${totalEarned.toLocaleString()} 币`;

    const wearItems = PART_CATEGORIES.map(c => ({
      label: c.label,
      val: Math.round(p0.wear[c.key])
    }));

    $('af1GamePostWearGrid').innerHTML = `
      <div class="af1-game-group p-4 flex items-center justify-between gap-3 af1-game-tabular">
        <div>
          <div class="text-sm font-extrabold text-[#1D1D1F]">★ zavaEV1 · 本站成绩</div>
          <div class="text-[11px] text-[#6E6E73] mt-0.5">
            本场积分 <strong class="text-[#1D1D1F]">+${p0EarnedPts}</strong>${p0HasFL ? '（含最快圈 +1）' : ''} · 整机总耐久 <strong class="text-[#1D1D1F]">${getCraftTotalDurability()}%</strong>
          </div>
        </div>
        <span class="px-3.5 py-1.5 rounded-full bg-white border border-[#1D1D1F] text-sm font-black text-[#1D1D1F]">
          ${p0.dnf ? '退赛 DNF' : `完赛 P${p0.rank}`}
        </span>
      </div>
      <div class="af1-game-group p-4 space-y-2.5 af1-game-tabular">
        <div class="text-xs font-extrabold text-[#1D1D1F]">六大核心部件赛后剩余寿命</div>
        ${wearItems.map(item => {
          const barCol = item.val <= 0 ? 'bg-[#DC2626]' : item.val < 30 ? 'bg-[#EF4444]' : item.val < 60 ? 'bg-[#1D1D1F]' : 'bg-[#22C55E]';
          const txtCol = item.val <= 0 ? 'text-[#B91C1C]' : item.val < 30 ? 'text-[#DC2626]' : item.val < 60 ? 'text-[#1D1D1F]' : 'text-[#15803D]';
          return `
            <div class="space-y-1">
              <div class="flex justify-between text-xs">
                <span class="text-[#424245] font-semibold">${item.label}</span>
                <strong class="${txtCol}">${item.val <= 0 ? '已报废 0%' : item.val + '%'}</strong>
              </div>
              <div class="h-1.5 bg-white rounded-full overflow-hidden border border-[#E5E7EB]">
                <div class="h-full ${barCol}" style="width:${item.val}%"></div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    setModalOpen('af1GameStandingsModal', true);
  }

  // =========================================================================
  // RACE DOM SYNC & EVENTS
  // =========================================================================
  function renderTimingTower() {
    const list = $('af1GameTimingList');
    if (!list) return;
    const ranked = [...state.pilots].sort((a, b) => a.rank - b.rank);
    const leader = ranked[0];
    const leaderDist = leader ? leader.totalDistance : 0;
    const leaderFinishTime = (leader && leader.finished) ? leader.finishTime : 0;

    const me = ranked.find(p => p.isPlayer);
    const label = '排名  ' + (me ? me.rank : '–') + '/' + ranked.length;
    if ($('af1ShowRank').textContent !== label) $('af1ShowRank').textContent = label;
    list.innerHTML = ranked.map(p => {
      const gapSec = p.finished && leaderFinishTime > 0
        ? Math.max(0, p.finishTime - leaderFinishTime).toFixed(1)
        : Math.max(0, (leaderDist - p.totalDistance) * 24).toFixed(1);
      const statusStr = p.dnf ? '<span class="text-[#DC2626] font-extrabold">退赛</span>'
        : p.finished ? (p.rank === 1 ? '<span class="text-[#1D1D1F] font-extrabold">完赛</span>' : `<span class="text-[#15803D] font-bold">+${gapSec}s</span>`)
        : p.inPit ? '<span class="text-[#0284C7] font-extrabold">进站</span>'
        : p.rank === 1 ? '<span class="text-[#1D1D1F] font-extrabold">领跑</span>'
        : `<span class="text-[#6E6E73]">+${gapSec}s</span>`;

      const rowBg = p.isPlayer ? 'bg-white/55 ring-1 ring-inset ring-[#1D1D1F]/20' : 'bg-transparent';
      const compCol = p.compound === 'soft' ? '#EF4444' : p.compound === 'hard' ? '#94A3B8' : '#EAB308';

      return `
        <div class="flex-1 min-h-0 px-3.5 flex items-center justify-between gap-1.5 ${rowBg} af1-game-tabular">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="w-4 text-center font-extrabold ${p.rank <= 3 ? 'text-[#1D1D1F]' : 'text-[#6E6E73]'}">${p.rank}</span>
            <span class="w-1.5 h-3.5 rounded-full shrink-0" style="background:${p.color}"></span>
            <span class="font-bold truncate ${p.isPlayer ? 'text-[#1D1D1F]' : 'text-[#424245]'}">${p.isPlayer ? '★ ' + p.short : p.short}</span>
          </div>
          <div class="flex items-center gap-1.5 text-[11px] shrink-0">
            <span class="w-4 h-4 rounded-full inline-flex items-center justify-center font-black text-[9px] bg-[#1D1D1F]" style="border:2px solid ${compCol}; color:#fff">${compLetter(p.compound)}</span>
            <span class="w-9 text-right">${statusStr}</span>
          </div>
        </div>
      `;
    }).join('');

    $('af1GameCoinsDisplay').textContent = state.coins.toLocaleString();
  }

  function syncPlayerCardUI() {
    const p = state.pilots.find(x => x.id === 'p0');
    if (!p) return;

    // 1. 蓝区：仅更新当前电池图标与速度
    const cb = $('af1GameP0Comp');
    if (cb) {
      cb.textContent = compLetter(p.compound);
      cb.className = `${compRingClass(p.compound)} !w-11 !h-11 !text-lg shadow-sm`;
    }
    const spdEl = $('af1GameP0Speed');
    if (spdEl) spdEl.textContent = String(Math.round(p.speedKmh));

    // 2. 绿区：驱动电量 & 动力单元双圆形进度条 (r=50, circumference ≈ 314.16)
    const CIRC = 314.16;
    const batInt = Math.max(0, Math.min(100, Math.round(p.battery)));
    const puInt  = Math.max(0, Math.min(100, Math.round(p.powerUnit)));

    const batTxt = $('af1GameP0BatTxt');
    const batColorHex = (p.compound === 'soft' && batInt < 25) || batInt < 22 ? '#DC2626' : batInt < 50 ? '#EAB308' : '#22C55E';
    if (batTxt) {
      batTxt.textContent = `${batInt}%`;
      batTxt.style.color = batColorHex === '#22C55E' ? '#15803D' : batColorHex === '#EAB308' ? '#B45309' : '#DC2626';
    }
    const batArc = $('af1GameBatRingArc');
    if (batArc) {
      batArc.setAttribute('stroke-dashoffset', (CIRC * (1 - batInt / 100)).toFixed(2));
      batArc.setAttribute('stroke', batColorHex);
    }

    const puTxt = $('af1GameP0PuTxt');
    if (puTxt) puTxt.textContent = `${puInt}%`;
    const puArc = $('af1GamePuRingArc');
    if (puArc) {
      puArc.setAttribute('stroke-dashoffset', (CIRC * (1 - puInt / 100)).toFixed(2));
    }

    // 3. 黄区：绿(省电) / 蓝(均衡) / 红(强攻) 三色实体按钮
    document.querySelectorAll('.af1-game-pace-btn').forEach(b => {
      const paceKey = b.dataset.af1Pace;
      const active = paceKey === p.pace;
      const cls = paceKey === 'eco'
        ? (active ? 'af1-game-pace-eco-active' : 'af1-game-pace-eco-idle')
        : paceKey === 'std'
        ? (active ? 'af1-game-pace-std-active' : 'af1-game-pace-std-idle')
        : (active ? 'af1-game-pace-atk-active' : 'af1-game-pace-atk-idle');
      b.className = `af1-game-pace-btn arcade-btn ${cls} py-3 text-sm font-extrabold !rounded-[16px]`;
    });

    // 4. 红区：三枚纯图标电池按钮 + 进站换电主按钮
    document.querySelectorAll('.af1-game-pit-comp').forEach(b => {
      const active = state.pitSelectedComp === b.dataset.af1Pitcomp;
      b.className = `af1-game-pit-comp arcade-btn py-3 !rounded-[16px] ${active ? 'arcade-btn-yellow' : 'arcade-btn-cream'}`;
    });

    const pitGridEl = $('af1GamePitCompGrid');
    const pitBpEl   = $('af1GamePitBlueprintBox');
    if (pitGridEl && pitBpEl) {
      const showBp = p.inPit && !p.dnf;
      pitGridEl.classList.toggle('hidden', showBp);
      pitBpEl.classList.toggle('hidden', !showBp);
      if (showBp) {
        const qPos = state.pitReleaseQueue ? (state.pitReleaseQueue.indexOf(p.id) + 1) : 0;
        const pct = p.pitPhase === 'entry' ? Math.round(5 + (p.pitProgress || 0) * 15)
          : p.pitPhase === 'approach' ? Math.round(20 + (p.pitSubProgress || 0) * 12)
          : p.pitPhase === 'service' ? Math.round(32 + (1 - Math.max(0, p.pitTimer) / 2.2) * 38)
          : p.pitPhase === 'release_wait' ? 74
          : p.pitPhase === 'exit_funnel' ? 84
          : Math.round(86 + (p.pitProgress || 0) * 14);
        const phaseLabel = p.pitPhase === 'entry' ? '黄色进入隧道'
          : p.pitPhase === 'approach' ? '降落至维修站'
          : p.pitPhase === 'service' ? '维修站作业中'
          : p.pitPhase === 'release_wait' ? (qPos > 0 ? `等待放飞 #${qPos}` : '申请放飞许可')
          : p.pitPhase === 'exit_funnel' ? '切入蓝色出口'
          : '蓝色离开隧道';
        $('af1GamePitBpBar').style.width = `${Math.min(100, pct)}%`;
        $('af1GamePitBpLabel').textContent = phaseLabel;
        $('af1GamePitBpTime').textContent = p.pitPhase === 'service'
          ? `${Math.max(0, p.pitTimer).toFixed(1)}s`
          : p.pitPhase === 'release_wait'
            ? (qPos > 0 ? `顺位 #${qPos}` : '待命')
            : `${Math.round(p.speedKmh || 65)} km/h`;
      }
    }

    const pitBtn = $('af1GamePitToggleBtn');
    if (pitBtn) {
      if (p.dnf) {
        pitBtn.disabled = true;
        pitBtn.textContent = '已退赛';
        pitBtn.className = 'arcade-btn arcade-btn-cream py-3 text-sm w-full font-extrabold';
      } else if (p.inPit) {
        pitBtn.disabled = true;
        pitBtn.textContent = '进站换电中...';
        pitBtn.className = 'arcade-btn arcade-btn-yellow py-3 text-sm w-full font-extrabold';
      } else if (p.pitRequested) {
        pitBtn.disabled = false;
        pitBtn.textContent = '取消进站换电';
        pitBtn.className = 'arcade-btn arcade-btn-cream py-3 text-sm w-full font-extrabold';
      } else {
        pitBtn.disabled = false;
        pitBtn.textContent = '进站换电';
        pitBtn.className = 'arcade-btn arcade-btn-yellow py-3 text-sm w-full font-extrabold';
      }
    }
  }

  function syncCameraDockButtons() {
    $('af1CamSwitch').textContent = state.camMode === 'race' ? '切换俯视' : '切换跟拍';
  }

  function syncRaceCanvasCursor() {
    const wrap = $('af1GameCanvasWrap');
    if (!wrap) return;
    if (state.viewMode === 'lobby' || state.camMode === 'manager') {
      wrap.classList.remove('cursor-pointer');
      wrap.classList.add('cursor-grab');
    } else {
      wrap.classList.remove('cursor-grab');
      wrap.classList.add('cursor-pointer');
    }
  }

  function setCameraMode(mode) {
    state.camMode = mode === 'race' ? 'race' : 'manager';
    state.draggingManagerCam = false;
    syncCameraDockButtons();
    syncRaceCanvasCursor();
    savePersistentState(state.viewMode === 'race' && state.phase === 'racing');
  }

  function setCameraHeight(h) {
    state.targetCamHeight = Math.max(10, Math.min(820, h));
    syncCameraDockButtons();
  }

  function setRaceCamDist(d) {
    state.targetRaceCamDist = Math.max(0, Math.min(42, d));
    syncCameraDockButtons();
  }

  function bindEvents() {
    const dock = $('af1TouchCamera');
    dock.addEventListener('pointerdown', e => e.stopPropagation());
    dock.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.id === 'af1CamSwitch') {
        setCameraMode(state.camMode === 'race' ? 'manager' : 'race');
      } else if (e.target.tagName === 'BUTTON') {
        const sign = e.target.id === 'af1CamFar' ? 1 : -1;
        if (state.camMode === 'race') setRaceCamDist(state.targetRaceCamDist + sign*3);
        else setCameraHeight(state.targetCamHeight * (sign > 0 ? 1.4 : 1/1.4));
      }
    });
    const gSoundBtn = $('af1GameGlobalSoundBtn');
    if (gSoundBtn) {
      gSoundBtn.addEventListener('click', () => {
        window.soundEnabled = !window.soundEnabled;
        gSoundBtn.textContent = window.soundEnabled ? '音效：开' : '音效：关';
        savePersistentState(state.viewMode === 'race' && state.phase === 'racing');
        if (window.soundEnabled) AudioFX.click();
      });
    }

    const wrap = $('af1GameCanvasWrap');
    wrap.addEventListener('wheel', (e) => {
      if (mapActive) return;
      e.preventDefault();
      if (state.viewMode === 'lobby') {
        state.showroomZoom = Math.max(6.5, Math.min(18, state.showroomZoom + (e.deltaY > 0 ? 1.1 : -1.1)));
      } else if (state.camMode === 'race') {
        // 比赛视角：滚轮上滚往前推进至驾驶员视角 (0)，下滚后退至完整管径+飞机 (30)
        setRaceCamDist(state.targetRaceCamDist + (e.deltaY > 0 ? 2.0 : -2.0));
      } else {
        const step = Math.max(8, state.targetCamHeight * 0.14);
        setCameraHeight(state.targetCamHeight + (e.deltaY > 0 ? step : -step));
      }
    }, { passive: false });

    wrap.addEventListener('pointerdown', (e) => {
      if (mapActive) return;
      if (e.button !== undefined && e.button !== 0) return;
      state.dragMovedDist = 0;
      state.suppressNextClick = false;
      state.lastDragX = e.clientX;
      state.lastDragY = e.clientY;
      if (state.viewMode === 'lobby') {
        state.draggingShowroom = true;
      } else if (state.viewMode === 'race' && state.camMode === 'manager') {
        state.draggingManagerCam = true;
        wrap.classList.add('cursor-grabbing');
      }
    });
    window.addEventListener('pointermove', (e) => {
      if (state.draggingShowroom) {
        state.showroomYaw += (e.clientX - state.lastDragX) * 0.01;
        state.lastDragX = e.clientX;
        state.lastDragY = e.clientY;
      } else if (state.draggingManagerCam) {
        const dx = e.clientX - state.lastDragX;
        const dy = e.clientY - state.lastDragY;
        state.lastDragX = e.clientX;
        state.lastDragY = e.clientY;
        state.dragMovedDist += Math.hypot(dx, dy);
        if (state.dragMovedDist > 6) state.suppressNextClick = true;
        state.managerYaw -= dx * 0.008;
        state.managerPitch = Math.max(0.18, Math.min(1.38, state.managerPitch + dy * 0.006));
      }
    });
    const endDrag = () => {
      state.draggingShowroom = false;
      if (state.draggingManagerCam) {
        state.draggingManagerCam = false;
        wrap.classList.remove('cursor-grabbing');
      }
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    // 左窗（兼容旧 DOM）：点击 5 大部件状态小胶囊，快速切到右侧对应零件分类
    if ($('af1GameLeftPartPills')) $('af1GameLeftPartPills').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-af1-jumpcat]');
      if (!btn) return;
      AudioFX.click();
      state.activePartCat = btn.dataset.af1Jumpcat;
      savePersistentState(false);
      syncLobbyUI();
    });

    // 右窗上区：点击总览零部件卡片，将对应分类零件库置顶并平滑滚至顶部
    if ($('af1GameOverviewGrid')) $('af1GameOverviewGrid').addEventListener('click', (e) => {
      const cardBtn = e.target.closest('button[data-af1-overview-cat]');
      if (!cardBtn) return;
      AudioFX.click();
      state.activePartCat = cardBtn.dataset.af1OverviewCat;
      savePersistentState(false);
      syncLobbyUI();
      const libBody = $('af1GamePartsCatalogBody');
      if (libBody) {
        if (typeof libBody.scrollTo === 'function') {
          libBody.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          libBody.scrollTop = 0;
        }
      }
    });

    // 左窗（兼容旧 DOM）：一键批量换新
    if ($('af1GameBatchReplaceBtn')) $('af1GameBatchReplaceBtn').addEventListener('click', () => {
      let replaced = 0;
      PART_CATEGORIES.forEach(c => {
        const w = Math.round(state.craftLoadout.wear[c.key]);
        if (w >= 100) return;
        const eqId = state.craftLoadout.equipped[c.key];
        if ((state.inventory[eqId] || 0) > 0) {
          state.inventory[eqId]--;
          state.craftLoadout.wear[c.key] = 100;
          replaced++;
        }
      });

      // 若本次没有可用库存备件，则执行一键购件整备
      if (replaced === 0) {
        let needCost = 0;
        const buyList = [];
        PART_CATEGORIES.forEach(c => {
          const w = Math.round(state.craftLoadout.wear[c.key]);
          if (w >= 100) return;
          const eqId = state.craftLoadout.equipped[c.key];
          const def = getPartDef(eqId);
          if (def.obtain === 'buy' && def.price > 0) {
            needCost += def.price;
            buyList.push(c.key);
          }
        });
        if (buyList.length > 0 && state.coins >= needCost) {
          state.coins -= needCost;
          buyList.forEach(k => { state.craftLoadout.wear[k] = 100; });
          replaced = buyList.length;
        }
      }

      if (replaced > 0) {
        AudioFX.pitGun();
        savePersistentState(false);
        syncLobbyUI();
        updateSaveIndicator(`已完成 ${replaced} 项部件批量换新`);
      }
    });

    // 右窗：五大零件分类切换
    document.querySelectorAll('.af1-game-cat-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        state.activePartCat = btn.dataset.af1Cat;
        savePersistentState(false);
        syncLobbyUI();
      });
    });

    // 右窗：三款涂装切换委托
    if ($('af1GameLiveryBar')) $('af1GameLiveryBar').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-af1-livery]');
      if (!btn || btn.disabled) return;
      const liv = LIVERIES.find(l => l.id === btn.dataset.af1Livery && l.ready);
      if (!liv || liv.id === state.activeLivery) return;
      AudioFX.click();
      state.activeLivery = liv.id;
      savePersistentState(false);
      syncLobbyUI();
    });

    // 右窗动态零件操作委托（装备 / 替换受损件 / 购买入库 / 免费领取任务限定件）
    $('af1GamePartsCatalogBody').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-af1-action]');
      if (!btn) return;
      const action = btn.dataset.af1Action;
      const partId = btn.dataset.af1Part;
      const def = getPartDef(partId);
      const loadout = state.craftLoadout;

      if (action === 'equip') {
        const qty = state.inventory[partId] || 0;
        if (qty <= 0) return;
        AudioFX.pitGun();
        const oldId = loadout.equipped[def.cat];
        if (loadout.wear[def.cat] > 0) {
          state.inventory[oldId] = (state.inventory[oldId] || 0) + 1;
        }
        state.inventory[partId] = qty - 1;
        loadout.equipped[def.cat] = partId;
        loadout.wear[def.cat] = 100;
        savePersistentState();
        syncLobbyUI();
      } else if (action === 'replace') {
        const qty = state.inventory[partId] || 0;
        if (qty <= 0) return;
        AudioFX.pitGun();
        state.inventory[partId] = qty - 1;
        loadout.wear[def.cat] = 100;
        savePersistentState();
        syncLobbyUI();
      } else if (action === 'buy') {
        if (state.coins < def.price) return;
        AudioFX.pitGun();
        state.coins -= def.price;
        state.inventory[partId] = (state.inventory[partId] || 0) + 1;
        savePersistentState();
        syncLobbyUI();
      } else if (action === 'claim') {
        if (state.claimedQuests[partId]) return;
        AudioFX.pitGun();
        state.claimedQuests[partId] = true;
        state.inventory[partId] = (state.inventory[partId] || 0) + 1;
        savePersistentState();
        syncLobbyUI();
      }
    });

    $('af1GameDailyCheckIn').addEventListener('click', () => {
      const today = new Date().toISOString().slice(0, 10);
      if (state.checkedInDate === today) return;
      AudioFX.pitGun();
      state.checkedInDate = today;
      state.coins += 1000;
      state.inventory.rotor1 = (state.inventory.rotor1 || 0) + 1;
      savePersistentState();
      syncLobbyUI();
    });

    document.querySelectorAll('.af1-game-circuit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        state.selectedCircuitId = btn.dataset.af1Circuit;
        savePersistentState(false);
        syncLobbyUI();
      });
    });

    document.querySelectorAll('.af1-game-start-comp').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        state.startCompound = btn.dataset.af1Startc;
        savePersistentState();
        syncLobbyUI();
      });
    });

    // 大厅 <-> 赛场 双态切换
    $('af1GameOpenPrepBtn').addEventListener('click', () => {
      if (PART_CATEGORIES.some(c => Math.round(state.craftLoadout.wear[c.key]) <= 0)) return;
      AudioFX.click();
      syncLobbyUI();
      setModalOpen('af1GamePrepModal', true);
    });
    $('af1GameClosePrepModal').addEventListener('click', () => { AudioFX.click(); setModalOpen('af1GamePrepModal', false); });

    document.querySelectorAll('.af1-game-league-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        state.selectedLeague = btn.dataset.af1League;
        savePersistentState(false);
        syncLobbyUI();
      });
    });

    $('af1ShowRank').addEventListener('click', e => {
      const btn = e.currentTarget;
      btn.setAttribute('aria-expanded',String(btn.getAttribute('aria-expanded') !== 'true'));
    });
    $('af1GameEnterRaceBtn').addEventListener('click', () => {
      if (PART_CATEGORIES.some(c => Math.round(state.craftLoadout.wear[c.key]) <= 0)) return;
      AudioFX.click();
      setModalOpen('af1GamePrepModal', false);
      setViewMode('race');
    });
    $('af1GameBtnBackLobby').addEventListener('click', () => { AudioFX.click(); savePersistentState(false); setViewMode('lobby'); });

    $('af1GameProfileRank').addEventListener('click', () => {
      AudioFX.click();
      renderLeagueStandingsModal();
      setModalOpen('af1GameLeagueModal', true);
    });
    $('af1GameCloseLeagueModal').addEventListener('click', () => { AudioFX.click(); setModalOpen('af1GameLeagueModal', false); });



    // 比赛态双视角镜头与极简顶栏控制事件（开启/暂停 + 倍速切换 + 空格弹射）
    // 比赛画面直接鼠标点击切换「经理视角 <-> 比赛视角」
    wrap.addEventListener('click', () => {
      if (mapActive) return;
      if (state.viewMode !== 'race') return;
      if (state.suppressNextClick) {
        state.suppressNextClick = false;
        return;
      }
      AudioFX.click();
      const nextMode = state.camMode === 'manager' ? 'race' : 'manager';
      setCameraMode(nextMode);
      showLapBanner(nextMode === 'race' ? '已切换到跟拍视角' : '已切换到俯视视角');
    });

    $('af1GamePlayPauseBtn').addEventListener('click', () => {
      if (state.launchWindowOpen) { triggerLaunchBoost(); return; }
      if (state.phase === 'grid' || state.phase === 'lights') {
        startFiveLightsSequence();
        return;
      }
      if (state.phase === 'racing') {
        AudioFX.click();
        state.paused = !state.paused;
        syncTopRaceControls();
      }
    });

    const speedBtnEl = $('af1GameSpeedToggleBtn');
    if (speedBtnEl) {
      speedBtnEl.addEventListener('click', () => {
        AudioFX.click();
        state.simSpeed = state.simSpeed === 1 ? 2 : 1;
        syncTopRaceControls();
      });
    }

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && state.viewMode === 'race' && state.launchWindowOpen) {
        e.preventDefault();
        triggerLaunchBoost();
      }
    });

    // 飞行节奏三档按键
    document.querySelectorAll('.af1-game-pace-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        const pilot = state.pilots.find(p => p.id === 'p0');
        if (pilot && !pilot.dnf) {
          if (btn.dataset.af1Pace === 'attack' && pilot.powerUnit < 5) {
            setRadio(`${pilot.name} 动力单元低于 5%，请先切至省电或均衡模式回能。`);
            return;
          }
          pilot.pace = btn.dataset.af1Pace;
          syncPlayerCardUI();
        }
      });
    });

    // 内嵌进站配方直选（如果已预约，同步更新目标配方）
    document.querySelectorAll('.af1-game-pit-comp').forEach(btn => {
      btn.addEventListener('click', () => {
        AudioFX.click();
        state.pitSelectedComp = btn.dataset.af1Pitcomp;
        const pilot = state.pilots.find(p => p.id === 'p0');
        if (pilot && pilot.pitRequested && !pilot.inPit) {
          pilot.pitNextComp = state.pitSelectedComp;
          setRadio(`${pilot.name} 进站目标已实时调整为【${compLabel(pilot.pitNextComp)}】。`);
        }
        savePersistentState(state.phase === 'racing');
        syncPlayerCardUI();
      });
    });

    // 内嵌一键预约 / 取消进站按钮（零弹窗打断）
    $('af1GamePitToggleBtn').addEventListener('click', () => {
      AudioFX.click();
      const pilot = state.pilots.find(p => p.id === 'p0');
      if (!pilot || pilot.dnf || pilot.inPit) return;
      if (pilot.pitRequested) {
        pilot.pitRequested = false;
        setRadio(`${pilot.name} 已取消本圈进站预约，继续留在透明管赛道推进。`);
      } else {
        pilot.pitRequested = true;
        pilot.pitNextComp = state.pitSelectedComp;
        setRadio(`${pilot.name} 收到进站指令！本圈驶入 S5 支道更换【${compLabel(pilot.pitNextComp)}】。`);
      }
      syncPlayerCardUI();
    });

    $('af1GameCloseStandings').addEventListener('click', () => { AudioFX.click(); setModalOpen('af1GameStandingsModal', false); });
    $('af1GameFinishToLobbyBtn').addEventListener('click', () => {
      AudioFX.click(); state.round++; state.selectedCircuitId = CIRCUITS[(state.round - 1) % CIRCUITS.length].id; savePersistentState(false);
      setModalOpen('af1GameStandingsModal', false); setViewMode('lobby');
    });
    $('af1GameNextRoundBtn').addEventListener('click', () => {
      AudioFX.click(); state.round++; state.selectedCircuitId = CIRCUITS[(state.round - 1) % CIRCUITS.length].id; savePersistentState(false);
      setModalOpen('af1GameStandingsModal', false);
      if (PART_CATEGORIES.some(c => Math.round(state.craftLoadout.wear[c.key]) <= 0)) {
        setViewMode('lobby');
      } else {
        initRaceGrid();
      }
    });
  }

  let isMounted = false;
  let isActive = false;
  let globalListenersBound = false;
  let domEventsBound = false;
  let lastMountError = '';

  const quality = AF1Graphics.adaptive();
  let mapView = null, mapActive = false, lastDraw = 0;
  let glUnavailable = false, preferMap = AF1Graphics.lowData();
  function refreshDisplayChoice() {
    const map = preferMap || glUnavailable;
    $('af1ModeGL').disabled = glUnavailable;
    $('af1ModeGL').setAttribute('aria-pressed', String(!map));
    $('af1ModeMap').setAttribute('aria-pressed', String(map));
    $('af1ModeHint').textContent = glUnavailable ? '当前环境无法启用 3D，仍可完整参与比赛。' :
      map ? '省流量模式，保留策略、排名和进站换电。' : '支持俯视和跟拍，首次进入需加载赛道。';
  }
  function useMap(value) {
    const canvas = $('af1GameCanvas');
    if (value && !mapView) mapView = AF1Graphics.createMap($('af1MapCanvas'));
    mapActive = value;
    $('af1MapCanvas').hidden = !value;
    canvas.hidden = value;
    $('viewAf1Game').classList.toggle('af1-map-mode', value);
    if (value) {
      $('af1GameOverviewDots').replaceChildren();
      $('af1GameTagP0').classList.add('hidden');
    }
    resizeThree();
    lastDraw = 0;
  }
  function initRaceDisplay() {
    try {
      initThreeWorld();
      if (!renderer || !scene || !camera) throw new Error('无法初始化赛场');
      const canvas = renderer.domElement;
      canvas.addEventListener('webglcontextlost', e => {
        e.preventDefault();
        glUnavailable=true; refreshDisplayChoice(); useMap(true);
      });
      canvas.addEventListener('webglcontextrestored', () => {
        glUnavailable=false; refreshDisplayChoice(); useMap(preferMap);
        if (!mapActive && state.viewMode === 'race') rebuildTrackForRound(state.round);
      });
    } catch (err) {
      console.warn('[AF1Game] 切换到战术图',err);
      if (renderer) renderer.dispose();
      renderer = scene = camera = circuitDynamicGroup = null;
      craftMeshes.clear();
      glUnavailable=true; refreshDisplayChoice(); useMap(true);
    }
  }

  function detectWebGLSupport() {
    try {
      const testCanvas = document.createElement('canvas');
      if (!testCanvas || typeof testCanvas.getContext !== 'function') {
        return { ok: false, reason: '当前浏览器不支持 Canvas / WebGL 接口' };
      }
      const gl = testCanvas.getContext('webgl2') || testCanvas.getContext('webgl') || testCanvas.getContext('experimental-webgl');
      if (!gl) {
        return { ok: false, reason: '浏览器未启用硬件加速或当前环境禁用 WebGL 渲染上下文' };
      }
      try {
        const ext = gl.getExtension('WEBGL_lose_context');
        if (ext && typeof ext.loseContext === 'function') ext.loseContext();
      } catch (e) {}
      return { ok: true, reason: '' };
    } catch (err) {
      return { ok: false, reason: (err && err.message) ? err.message : '创建 WebGL 上下文失败' };
    }
  }

  function clearWebGLFallback() {
    const el = document.getElementById('af1GameWebGLFallback');
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function renderWebGLFallback(rootEl, reasonText) {
    clearWebGLFallback();
    if (!rootEl) return;
    const host = $('af1GameCanvasWrap') || rootEl;
    const overlay = document.createElement('div');
    overlay.id = 'af1GameWebGLFallback';
    overlay.style.cssText = 'position:absolute;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(255,255,255,0.96);backdrop-filter:blur(6px);';

    const card = document.createElement('div');
    card.style.cssText = 'max-width:460px;width:100%;background:#FFFFFF;border:1px solid rgba(15,23,42,0.12);border-radius:24px;padding:28px 24px;box-shadow:0 20px 50px rgba(15,23,42,0.12);text-align:center;color:#1D1D1F;font-family:inherit;';

    const badge = document.createElement('div');
    badge.style.cssText = 'display:inline-block;padding:4px 12px;border-radius:999px;background:#F3F4F6;border:1px solid #CBD5E1;color:#1D1D1F;font-size:12px;font-weight:700;margin-bottom:12px;';
    badge.textContent = '3D 图形环境不可用 (WebGL)';

    const title = document.createElement('h3');
    title.style.cssText = 'font-size:18px;font-weight:800;margin:0 0 10px 0;color:#1D1D1F;';
    title.textContent = 'AF1 3D 赛场暂时无法在此浏览器启动';

    const desc = document.createElement('p');
    desc.style.cssText = 'font-size:13px;line-height:1.65;color:#424245;margin:0 0 8px 0;';
    desc.textContent = '检测到当前浏览器环境未开启 WebGL / 硬件加速。你的游戏存档已安全保留，不会丢失；你仍可正常浏览低空信息站、空中商城与赛事TV。';

    const detail = document.createElement('p');
    detail.style.cssText = 'font-size:11px;line-height:1.5;color:#6E6E73;background:#F8FAFC;border:1px solid #E5E7EB;border-radius:12px;padding:8px 12px;margin:0 0 18px 0;word-break:break-word;';
    detail.textContent = '诊断信息：' + (reasonText || '无法创建 WebGL 上下文');

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;justify-content:center;';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.id = 'af1GameRetryWebGLBtn';
    retryBtn.style.cssText = 'padding:10px 18px;border-radius:999px;border:1px solid #1D1D1F;background:#1D1D1F;color:#FFFFFF;font-size:13px;font-weight:700;cursor:pointer;';
    retryBtn.textContent = '重新检测并启动';
    retryBtn.addEventListener('click', () => {
      clearWebGLFallback();
      mount();
    });

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.id = 'af1GameBackPortalBtn';
    backBtn.style.cssText = 'padding:10px 18px;border-radius:999px;border:1px solid rgba(15,23,42,0.16);background:#FFFFFF;color:#1D1D1F;font-size:13px;font-weight:700;cursor:pointer;';
    backBtn.textContent = '返回低空信息站';
    backBtn.addEventListener('click', () => {
      if (typeof window.switchModule === 'function') {
        window.switchModule('low-altitude');
      } else {
        window.location.hash = '';
      }
    });

    btnRow.appendChild(retryBtn);
    btnRow.appendChild(backBtn);
    card.appendChild(badge);
    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(detail);
    card.appendChild(btnRow);
    overlay.appendChild(card);

    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }
    host.appendChild(overlay);
  }

  function rollbackFailedMount(rootEl, reasonText) {
    isMounted = false;
    isActive = false;
    lastMountError = String(reasonText || 'WebGL 初始化失败');
    setViewportLock(false);
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (lobbyAx07Viewer && typeof lobbyAx07Viewer.pause === 'function') lobbyAx07Viewer.pause();
    try {
      if (renderer && typeof renderer.dispose === 'function') {
        renderer.dispose();
      }
    } catch (e) {}
    renderer = null;
    scene = null;
    camera = null;
    renderWebGLFallback(rootEl, lastMountError);
  }

  function setViewportLock(locked) {
    document.documentElement.classList.toggle('af1-game-active', !!locked);
    document.body.classList.toggle('af1-game-active', !!locked);
  }

  function mainLoop(now) {
    if (!isActive) {
      state.rafId = null;
      return;
    }
    state.rafId = requestAnimationFrame(mainLoop);
    if (document.hidden || (state.viewMode === 'lobby' && lobbyAx07Viewer)) {
      state.lastTs = now;
      return;
    }
    const dt = Math.min(0.05, Math.max(0, (now - state.lastTs) / 1000));
    state.lastTs = now;

    const dirScale = (window.AF1Director && typeof window.AF1Director.getTimeScale === 'function')
      ? window.AF1Director.getTimeScale()
      : null;
    if (dirScale === null) {
      updateSimulation(dt);
    } else if (dirScale > 0) {
      const baseSpd = Math.max(0.01, state.simSpeed || 1);
      updateSimulation(dt * (dirScale / baseSpd));
    }
    const p0Hum = state.pilots.find(x => x.id === 'p0');
    const humOn = state.viewMode === 'race' && state.phase === 'racing' && !state.paused && p0Hum && !p0Hum.dnf && !p0Hum.finished;
    AudioFX.updateMotorHum(humOn, p0Hum ? p0Hum.speedKmh : 0, p0Hum && p0Hum.wakeState === 'slipstream', p0Hum && (p0Hum.launchBoostTimer || 0) > 0);

    const hd = !!window.AF1Director?.isHdMode?.();
    const gap = mapActive ? 50 : (!hd && AF1Graphics.light() ? 32 : 0);
    if (now - lastDraw >= gap) {
      const drawDt = lastDraw ? Math.min(0.1, (now-lastDraw)/1000) : dt;
      lastDraw = now;
      if (mapActive) {
        if (state.viewMode === 'race') mapView.draw(getCurrentCircuit(), state.pilots);
      } else if (renderer) {
        if (quality.sample(now, hd)) resizeThree();
        update3DScene(drawDt, now);
      }
    }

    if (state.viewMode === 'race') {
      state.uiAccum += dt;
      if (state.uiAccum >= 0.12) {
        state.uiAccum = 0;
        renderTimingTower();
        syncPlayerCardUI();
      }
      if (state.phase === 'racing' && !state.paused) {
        state.saveAccum = (state.saveAccum || 0) + dt;
        if (state.saveAccum >= 1.5) {
          state.saveAccum = 0;
          savePersistentState(true);
        }
      }
    }
  }

  function mount() {
    const rootEl = $('viewAf1Game');
    if (!rootEl) {
      console.error('[AF1Game] 未找到 #viewAf1Game 节点。');
      return false;
    }
    if (typeof window.THREE === 'undefined') {
      const msg = '缺少 Three.js (r128) 渲染引擎，请刷新页面重试';
      console.error('[AF1Game]', msg);
      rollbackFailedMount(rootEl, msg);
      return false;
    }
    if (isMounted) {
      clearWebGLFallback();
      resume();
      return true;
    }

    // 1. 先载入玩家存档（确保即使 3D 失败也保留既有存档）
    loadPersistentState();

    // Keep the race scene and track assets out of the garage's initial load.
    const glCheck = detectWebGLSupport();
    glUnavailable = !glCheck.ok;
    $('af1ModeMap').onclick = () => { preferMap = true; refreshDisplayChoice(); };
    $('af1ModeGL').onclick = () => { preferMap = false; refreshDisplayChoice(); };
    refreshDisplayChoice();
    if (!glCheck.ok) {
      try { useMap(true); }
      catch (err) { rollbackFailedMount(rootEl, err.message); return false; }
    }

    clearWebGLFallback();
    lastMountError = '';
    isMounted = true;
    isActive = true;
    setViewportLock(true);

    if (!globalListenersBound) {
      globalListenersBound = true;
      window.addEventListener('resize', () => { if (isActive) resizeThree(); });
      window.addEventListener('pagehide', () => { if (isMounted) savePersistentState(state.viewMode === 'race' && state.phase === 'racing'); });
      window.addEventListener('beforeunload', () => { if (isMounted) savePersistentState(state.viewMode === 'race' && state.phase === 'racing'); });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && isMounted) {
          savePersistentState(state.viewMode === 'race' && state.phase === 'racing');
          AudioFX.updateMotorHum(false, 0, false, false);
        }
      });
    }
    if (!domEventsBound) {
      domEventsBound = true;
      bindEvents();
    }

    if (pendingRestoredRace) {
      if (typeof pendingRestoredRace.preferMap === 'boolean' && !AF1Graphics.lowData()) preferMap = pendingRestoredRace.preferMap;
      refreshDisplayChoice();
      setViewMode('race');
      restoreActiveRaceSnapshot(pendingRestoredRace);
      pendingRestoredRace = null;
    } else {
      setViewMode('lobby');
    }
    state.lastTs = performance.now();
    if (!lobbyAx07Viewer && window.AF1AX07Viewer && typeof window.AF1AX07Viewer.mount === 'function' && $('af1GameLobbyAx07Layer')) {
      try {
        lobbyAx07Viewer = window.AF1AX07Viewer.mount('af1GameLobbyAx07Layer', {
          equipped: Object.assign({}, state.craftLoadout.equipped),
          livery: getLiveryDef(state.activeLivery).id,
          autoRotate: false,
          spinRotors: true,
          exploded: false,
          defaultYaw: -0.62,
          defaultPitch: 0.44,
          defaultZoom: 1.0,
          staticOnly: glUnavailable,
          syncStorage: false
        });
        if (lobbyAx07Viewer) {
          lobbyAx07Viewer.setVisible(state.viewMode === 'lobby');
        }
      } catch (err) {
        console.warn('[AF1Game] 大厅 AX-07 展台挂载异常，保留轻量展台：', err);
        lobbyAx07Viewer = null;
      }
    }
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = requestAnimationFrame(mainLoop);
    requestAnimationFrame(() => resizeThree());
    return true;
  }

  function pause() {
    if (!isMounted) return;
    isActive = false;
    if (lobbyAx07Viewer) lobbyAx07Viewer.pause();
    setViewportLock(false);
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    AudioFX.updateMotorHum(false, 0, false, false);
    savePersistentState(state.viewMode === 'race' && state.phase === 'racing');
  }

  function resume() {
    if (!isMounted) {
      mount();
      return;
    }
    if (isActive) {
      requestAnimationFrame(() => resizeThree());
      return;
    }
    isActive = true;
    setViewportLock(true);
    state.lastTs = performance.now();
    if (state.viewMode === 'lobby' && lobbyAx07Viewer && typeof lobbyAx07Viewer.resume === 'function') {
      lobbyAx07Viewer.resume();
    }
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = requestAnimationFrame(mainLoop);
    requestAnimationFrame(() => resizeThree());
  }

  function syncSoundState(enabled) {
    if (typeof enabled === 'boolean') window.soundEnabled = enabled;
    if (window.soundEnabled === false) {
      AudioFX.updateMotorHum(false, 0, false, false);
    }
  }

  let directorIsolationSnapshot = null;

  function enterDirectorIsolation() {
    if (directorIsolationSnapshot) return;
    try {
      directorIsolationSnapshot = JSON.parse(JSON.stringify({
        round: state.round,
        selectedLeague: state.selectedLeague,
        selectedCircuitId: state.selectedCircuitId,
        racesCompleted: state.racesCompleted,
        winsCount: state.winsCount,
        coins: state.coins,
        checkedInDate: state.checkedInDate,
        claimedQuests: state.claimedQuests,
        activeLivery: state.activeLivery,
        startCompound: state.startCompound,
        pitSelectedComp: state.pitSelectedComp,
        inventory: state.inventory,
        craftLoadout: state.craftLoadout,
        seasonPoints: state.seasonPoints
      }));
    } catch (e) {
      directorIsolationSnapshot = null;
    }
  }

  function exitDirectorIsolation() {
    if (!directorIsolationSnapshot) return;
    try {
      const snap = directorIsolationSnapshot;
      directorIsolationSnapshot = null;
      state.round = snap.round;
      state.selectedLeague = snap.selectedLeague;
      state.selectedCircuitId = snap.selectedCircuitId;
      state.racesCompleted = snap.racesCompleted;
      state.winsCount = snap.winsCount;
      state.coins = snap.coins;
      state.checkedInDate = snap.checkedInDate;
      state.claimedQuests = snap.claimedQuests;
      state.activeLivery = snap.activeLivery;
      state.startCompound = snap.startCompound;
      state.pitSelectedComp = snap.pitSelectedComp;
      state.inventory = snap.inventory;
      state.craftLoadout = snap.craftLoadout;
      state.seasonPoints = snap.seasonPoints;
      if (typeof syncCraftVisualsTo3D === 'function') syncCraftVisualsTo3D();
      if (typeof renderLobbyUI === 'function') renderLobbyUI();
      if (typeof syncPlayerCardUI === 'function') syncPlayerCardUI();
    } catch (e) {
      directorIsolationSnapshot = null;
    }
  }

  function getDirectorCamera() {
    return {
      camMode: state.camMode,
      camHeight: state.camHeight,
      targetCamHeight: state.targetCamHeight,
      managerYaw: state.managerYaw,
      managerPitch: state.managerPitch,
      raceCamDist: state.raceCamDist,
      targetRaceCamDist: state.targetRaceCamDist
    };
  }

  function setDirectorCamera(s) {
    if (!s) return;
    if (s.camMode) setCameraMode(s.camMode);
    if (typeof s.camHeight === 'number') state.camHeight = s.camHeight;
    if (typeof s.targetCamHeight === 'number') state.targetCamHeight = s.targetCamHeight;
    if (typeof s.managerYaw === 'number') state.managerYaw = s.managerYaw;
    if (typeof s.managerPitch === 'number') state.managerPitch = s.managerPitch;
    if (typeof s.raceCamDist === 'number') state.raceCamDist = s.raceCamDist;
    if (typeof s.targetRaceCamDist === 'number') state.targetRaceCamDist = s.targetRaceCamDist;
  }

  function resetDirectorCamera() {
    setCameraMode('manager');
    state.targetCamHeight = 140;
    state.camHeight = 140;
    state.managerYaw = -0.68;
    state.managerPitch = 0.56;
    state.targetRaceCamDist = 12;
    state.raceCamDist = 12;
  }

  window.AF1Game = {
    enterDirectorIsolation,
    exitDirectorIsolation,
    getDirectorCamera,
    setDirectorCamera,
    resetDirectorCamera,
    getCanvas: () => state.viewMode === 'lobby' ? lobbyAx07Viewer?.getCanvas?.() || null : mapActive ? mapView.canvas : (renderer ? renderer.domElement : null),
    renderOnce: () => { if (state.viewMode === 'lobby') return; if (mapActive) mapView.draw(getCurrentCircuit(),state.pilots); else if (renderer && scene && camera) renderer.render(scene, camera); },
    mount,
    init: mount,
    pause,
    resume,
    resize: resizeThree,
    syncSoundState,
    getPlayerCraftVisual,
    isMounted: () => isMounted,
    isActive: () => isActive,
    setViewMode,
    setCameraMode,
    setCameraHeight,
    resetSave: resetPersistentState,
    detectWebGLSupport,
    getLastError: () => lastMountError,
    getState: () => ({ graphics: mapActive ? '2d' : 'webgl', viewMode: state.viewMode, round: state.round, coins: state.coins, mounted: isMounted, active: isActive, lastError: lastMountError })
  };
})();
