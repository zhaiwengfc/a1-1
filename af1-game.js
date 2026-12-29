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
  const BAY07_DISTANT_GLB_URL = './game-assets/pit/AF1-Bay07-Distant.glb?v=173';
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
      const scale=([x,y,z])=>[x*PLAN_SCALE,y,z*PLAN_SCALE];
      // Data is cached after conversion. Never transform a cached curve twice.
      for(const key of ['main','entry','exit']) data.routes[key]=data.routes[key].map(scale);
      data.hub=scale(data.hub);
      for(const b of data.bays) {
        b.position=scale(b.position);
        b.approach=b.approach.map(scale);
        b.clear=b.clear.map(scale);
      }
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
          toolRestY: tool ? tool.rotation.y : 0,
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

  // Project asset coordinates once per track. Keep deck heights and aircraft scale unchanged.
  const PLAN_SCALE=.90;
  let planCurve=null,planBox=null,gridCurve=null,gridAngle=0;
  const SHOTS = {A:740,B:27,C:5.25};
  // Independent bearings from the tail and elevations above the horizon.
  const followAxes = {
    B:{bearing:'raceBearing',elevation:'raceElevation'},
    C:{bearing:'closeBearing',elevation:'closeElevation'}
  };
  const followDefaults = {raceBearing:0,raceElevation:.65,closeBearing:0,closeElevation:.38};
  function restoreFollowAngles(saved) {
    for(const {bearing,elevation} of Object.values(followAxes)){
      state[bearing]=Number.isFinite(saved?.[bearing]) ? saved[bearing] : followDefaults[bearing];
      state[elevation]=Number.isFinite(saved?.[elevation]) ? bound(saved[elevation],.22,1.22) : followDefaults[elevation];
    }
  }
  function followAngles() {
    return {raceBearing:state.raceBearing,raceElevation:state.raceElevation,
      closeBearing:state.closeBearing,closeElevation:state.closeElevation};
  }
  function focusOnPit() {
    return window.AF1Director?.getFocusTarget?.()==='pit' && pitHubCenter;
  }
  const legacyShot=h=>h>=340?'A':h<=10?'C':'B';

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

  // Open Circuit 04 longitudinal width ratios. One closed lap, indexed in the
  // same arc-length coordinate as getPointAt. Identical samples are baked into
  // each GLB. Linear blending cannot overshoot the slope bound at a knot.
  const courseWidths = {"sh_bund":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.9999998,0.9999894,0.9999308,0.9997266,0.999208,0.9982043,0.9966655,0.9947049,0.9925064,0.9902123,0.9878906,0.9855655,0.9832403,0.9809152,0.97859,0.9762649,0.9739397,0.9716146,0.9692894,0.9669643,0.9646391,0.962314,0.9599888,0.9576637,0.9553386,0.9530134,0.9506883,0.9483631,0.946038,0.9437128,0.9413877,0.9390625,0.9367374,0.9344122,0.9320871,0.9297619,0.9274368,0.9251116,0.9227865,0.9204613,0.9181362,0.915811,0.9134859,0.9111609,0.908846,0.9065788,0.9044561,0.9026462,0.9013205,0.9005301,0.9001629,0.900035,0.9000036,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.8999999,0.8999911,0.8999401,0.8997592,0.8992933,0.8983806,0.896967,0.8951521,0.8931073,0.8909684,0.8888021,0.886632,0.8844618,0.8822917,0.8801216,0.8779514,0.8757813,0.8736112,0.871441,0.8692709,0.8671008,0.8649306,0.8627605,0.8605904,0.8584282,0.8563062,0.8543091,0.8525899,0.8513125,0.850537,0.850169,0.8500367,0.8499871,0.8499039,0.8496499,0.849046,0.8479426,0.8463297,0.8443452,0.8421668,0.8399164,0.8376471,0.8353763,0.8331055,0.8308347,0.8285638,0.826293,0.824022,0.8217511,0.8194801,0.817209,0.8149378,0.8126665,0.8103959,0.8081402,0.8059459,0.8039243,0.8022498,0.8010733,0.8004078,0.800117,0.8000225,0.8000016,0.8,0.8,0.8,0.8,0.8000016,0.8000212,0.8001084,0.8003751,0.8009812,0.8020464,0.8035557,0.8053718,0.8073396,0.8093608,0.8113948,0.8134295,0.8154641,0.8174986,0.8195331,0.8215676,0.8236021,0.8256365,0.8276709,0.8297053,0.8317397,0.8337741,0.8358085,0.8378428,0.8398771,0.8419056,0.8439008,0.8457895,0.8474333,0.8486752,0.8494456,0.8498206,0.8499585,0.8499948,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.8499989,0.8499826,0.8499071,0.8496704,0.8491203,0.8481346,0.8467163,0.8449909,0.8431095,0.8411716,0.8392195,0.8372665,0.8353135,0.8333605,0.8314075,0.8294545,0.8275014,0.8255484,0.8235953,0.8216422,0.8196891,0.817736,0.8157828,0.8138296,0.8118764,0.8099232,0.8079742,0.8060528,0.8042234,0.8026131,0.8013751,0.8005893,0.8001964,0.8000474,0.8000066,0.8,0.8,0.8,0.8000001,0.800009,0.8000632,0.8002579,0.8007655,0.8017702,0.8033397,0.8053677,0.8076618,0.8100662,0.8125032,0.8149449,0.8173865,0.819828,0.8222695,0.824711,0.8271524,0.8295938,0.8320352,0.8344766,0.8369179,0.8393592,0.8418005,0.8442418,0.8466831,0.8491244,0.8515657,0.8540069,0.8564482,0.8588895,0.8613307,0.863772,0.8662132,0.8686545,0.8710957,0.873537,0.8759782,0.8784195,0.8808607,0.8833019,0.8857432,0.8881843,0.8906157,0.8929995,0.8952373,0.8971544,0.8985689,0.89942,0.8998196,0.8999606,0.8999957,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.899998,0.8999757,0.8998778,0.8995824,0.8989182,0.8977618,0.8961357,0.8941894,0.892087,0.8899302,0.8877607,0.8855906,0.8834205,0.8812503,0.8790802,0.8769101,0.87474,0.8725699,0.8703997,0.8682296,0.8660595,0.8638893,0.8617192,0.8595529,0.8574296,0.8554688,0.8539383,0.8532223,0.853608,0.8550592,0.857247,0.8597987,0.8624789,0.8651898,0.8679024,0.8706149,0.8733275,0.87604,0.8787526,0.8814652,0.8841777,0.8868903,0.8896029,0.8923154,0.895028,0.8977405,0.9004531,0.9031656,0.9058781,0.9085907,0.9113032,0.9140157,0.9167282,0.9194407,0.9221533,0.9248658,0.9275783,0.9302909,0.9330034,0.9357159,0.9384285,0.941141,0.9438535,0.946566,0.9492786,0.9519911,0.9547036,0.9574162,0.9601287,0.9628413,0.9655539,0.9682665,0.9709791,0.9736918,0.9764045,0.9791172,0.9818301,0.9845431,0.9872557,0.989954,0.9925892,0.9950389,0.9971007,0.9985826,0.9994452,0.9998347,0.9999662,0.999997,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0],"sz_bay":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.9999954,0.9999612,0.9998283,0.9994584,0.9986755,0.9973704,0.995586,0.9934825,0.9912248,0.9889131,0.9865885,0.9842634,0.9819383,0.9796131,0.977288,0.9749628,0.9726377,0.9703125,0.9679874,0.9656622,0.9633371,0.961012,0.9586868,0.9563617,0.9540365,0.9517114,0.9493862,0.9470611,0.944736,0.9424108,0.9400857,0.9377605,0.9354354,0.9331102,0.9307851,0.9284599,0.9261347,0.9238096,0.9214844,0.9191593,0.9168341,0.914509,0.9121838,0.9098631,0.9075718,0.9053783,0.9034203,0.9018741,0.9008499,0.9003059,0.9000825,0.9000143,0.9000006,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.8999948,0.899959,0.8998242,0.8994566,0.8986928,0.8974393,0.8957468,0.8937686,0.8916555,0.8894962,0.8873265,0.8851563,0.8829862,0.8808161,0.8786459,0.8764758,0.8743057,0.8721355,0.8699654,0.8677953,0.8656251,0.863455,0.8612848,0.8591193,0.8569828,0.8549414,0.8531262,0.8517014,0.8507651,0.8502726,0.8500725,0.8500122,0.8500004,0.8499999,0.8499911,0.8499413,0.8497672,0.8493203,0.8484384,0.8470539,0.8452477,0.8431848,0.8410086,0.8387961,0.8365765,0.8343569,0.8321374,0.8299178,0.8276983,0.8254788,0.8232593,0.8210399,0.8188204,0.816601,0.8143816,0.8121622,0.8099448,0.8077472,0.8056217,0.8036837,0.8020996,0.8010001,0.8003821,0.8001113,0.8000221,0.8000017,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.800001,0.8000183,0.8000997,0.8003584,0.8009719,0.8021008,0.8037729,0.8058605,0.8081786,0.8105896,0.8130276,0.8154693,0.817911,0.8203527,0.8227946,0.8252364,0.8276783,0.83012,0.8325617,0.8350034,0.837445,0.8398865,0.8423279,0.8447693,0.8472107,0.8496521,0.8520934,0.8545347,0.856976,0.8594172,0.8618585,0.8642997,0.866741,0.8691822,0.8716234,0.8740646,0.8765058,0.878947,0.8813882,0.8838294,0.8862706,0.8887106,0.8911332,0.8934887,0.8956608,0.8974706,0.8987606,0.89951,0.899851,0.8999684,0.8999969,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.8999977,0.8999749,0.8998798,0.8996,0.8989789,0.8978999,0.8963751,0.8945356,0.8925347,0.8904739,0.8883974,0.8863195,0.8842417,0.8821639,0.8800862,0.8780084,0.8759306,0.8738528,0.871775,0.8696972,0.8676195,0.8655417,0.8634639,0.8613861,0.8593102,0.8572529,0.855263,0.8534486,0.8519656,0.8509363,0.8503577,0.8501042,0.8500206,0.8500016,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.8499977,0.8499757,0.8498845,0.8496176,0.8490275,0.8480062,0.8465671,0.8448343,0.8429517,0.8410135,0.8390609,0.8371072,0.8351536,0.8332001,0.8312467,0.8292933,0.8273401,0.8253869,0.8234339,0.8214808,0.8195279,0.817575,0.8156221,0.8136693,0.8117165,0.8097638,0.8078179,0.805906,0.8040986,0.802524,0.8013264,0.8005713,0.8001931,0.8000478,0.800007,0.8000001,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8000002,0.8000115,0.8000742,0.8002907,0.8008415,0.8019193,0.8035996,0.8057798,0.8082605,0.8108721,0.8135246,0.8161839,0.8188424,0.8215002,0.8241575,0.8268145,0.8294711,0.8321276,0.8347839,0.8374402,0.8400963,0.8427525,0.8454085,0.8480646,0.8507206,0.8533766,0.8560326,0.8586886,0.8613446,0.8640006,0.8666566,0.8693126,0.8719686,0.8746246,0.8772807,0.8799367,0.8825928,0.8852488,0.8879049,0.8905611,0.8932172,0.8958735,0.8985298,0.9011862,0.9038428,0.9064996,0.9091568,0.9118145,0.9144728,0.9171317,0.919791,0.9224502,0.9251089,0.927767,0.9304247,0.933082,0.9357392,0.9383962,0.9410532,0.9437102,0.9463671,0.949024,0.9516809,0.9543378,0.9569947,0.9596515,0.9623084,0.9649652,0.9676222,0.9702791,0.9729361,0.9755931,0.9782502,0.9809074,0.9835647,0.9862221,0.9888737,0.9914891,0.9939862,0.9962032,0.9979393,0.9990764,0.9996723,0.9999133,0.9999855,0.9999995,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0],"cq_8d":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.9999985,0.9999767,0.9998745,0.9995526,0.9988106,0.9975049,0.995669,0.9934831,0.9911354,0.9887352,0.9863244,0.9839133,0.9815022,0.9790911,0.97668,0.9742689,0.9718578,0.9694466,0.9670355,0.9646244,0.9622132,0.959802,0.9573906,0.9549791,0.9525674,0.9501556,0.9477437,0.9453319,0.9429202,0.9405085,0.938097,0.9356855,0.9332741,0.9308627,0.9284514,0.9260401,0.9236289,0.9212177,0.9188065,0.9163954,0.9139843,0.9115732,0.909162,0.9067502,0.9043367,0.9019191,0.8994951,0.8970639,0.8946272,0.8921874,0.8897464,0.887305,0.8848637,0.8824224,0.879981,0.8775397,0.8750983,0.8726569,0.8702156,0.8677742,0.8653327,0.8628913,0.8604517,0.8580343,0.855703,0.853603,0.8519381,0.8508468,0.8502862,0.8500699,0.85001,0.8500001,0.8499995,0.8499859,0.849915,0.8496763,0.849094,0.8480185,0.8464463,0.8445234,0.8424267,0.8402701,0.8380997,0.8359289,0.8337584,0.8315882,0.8294182,0.8272483,0.8250785,0.8229089,0.8207393,0.8185698,0.8164003,0.8142309,0.8120615,0.8098925,0.8077357,0.8056333,0.8036925,0.8020874,0.8009712,0.8003546,0.8000958,0.8000167,0.8000008,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.800003,0.8000321,0.8001566,0.8005233,0.801322,0.8026602,0.8044713,0.8065731,0.8088,0.8110647,0.8133358,0.8156069,0.817878,0.820149,0.8224201,0.8246911,0.8269622,0.8292333,0.8315043,0.8337754,0.8360465,0.8383175,0.8405858,0.8428285,0.8449775,0.8468872,0.8483678,0.8493092,0.8497755,0.8499481,0.8499934,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.85,0.8499999,0.8499911,0.8499379,0.8497456,0.8492473,0.8482773,0.8467975,0.8449309,0.8428587,0.8407099,0.8385415,0.8363713,0.8342012,0.832031,0.8298609,0.8276908,0.8255207,0.8233505,0.8211804,0.8190103,0.8168402,0.8146701,0.8125,0.8103299,0.8081678,0.8060477,0.8040615,0.8023737,0.8011527,0.8004436,0.8001281,0.8000249,0.8000019,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8000064,0.8000522,0.8002295,0.8007145,0.8017045,0.8032756,0.8053155,0.8076204,0.8100303,0.8124689,0.8149108,0.8173524,0.8197939,0.8222352,0.8246765,0.8271176,0.8295588,0.8319999,0.8344409,0.836882,0.839323,0.841764,0.844205,0.846646,0.849087,0.8515279,0.8539689,0.8564099,0.8588509,0.8612919,0.8637328,0.8661738,0.8686149,0.8710559,0.8734969,0.875938,0.878379,0.8808202,0.8832613,0.8857025,0.8881438,0.890578,0.8929708,0.8952269,0.8971672,0.8985967,0.8994466,0.8998352,0.8999664,0.8999969,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.899992,0.8999402,0.8997473,0.899235,0.8982159,0.8966332,0.8946109,0.892348,0.889993,0.8876134,0.8852315,0.8828495,0.8804676,0.8780858,0.8757039,0.8733221,0.8709402,0.8685584,0.8661767,0.8637949,0.8614132,0.8590482,0.8567744,0.8547938,0.8534747,0.8532018,0.854089,0.8558787,0.8581607,0.860631,0.8631512,0.8656764,0.8682015,0.8707267,0.873252,0.8757772,0.8783025,0.8808278,0.8833532,0.8858787,0.8884042,0.8909299,0.8934557,0.8959818,0.8985081,0.9010346,0.9035614,0.9060883,0.908615,0.9111415,0.9136677,0.9161938,0.9187198,0.9212456,0.9237714,0.9262971,0.9288228,0.9313484,0.933874,0.9363996,0.9389252,0.9414507,0.9439763,0.9465018,0.9490272,0.9515527,0.9540782,0.9566036,0.959129,0.9616545,0.9641799,0.9667053,0.9692307,0.9717561,0.9742814,0.9768068,0.9793322,0.9818575,0.9843829,0.9869083,0.9894309,0.9919268,0.9943233,0.9964615,0.9981305,0.9992013,0.9997374,0.9999383,0.9999918,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0],"zh_coast":[1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,0.9999991,0.9999835,0.9999086,0.9996674,0.9990867,0.9980018,0.996372,0.9943137,0.9920102,0.9896048,0.9871684,0.9847271,0.9822858,0.9798444,0.9774031,0.9749618,0.9725205,0.9700792,0.9676379,0.9651966,0.9627552,0.9603139,0.9578726,0.9554313,0.95299,0.9505486,0.9481073,0.945666,0.9432247,0.9407834,0.938342,0.9359006,0.933459,0.9310174,0.9285758,0.9261341,0.9236925,0.9212508,0.9188092,0.9163676,0.9139261,0.9114856,0.909061,0.9066985,0.9045082,0.9026651,0.9013308,0.9005394,0.9001697,0.9000381,0.9000044,0.9,0.9,0.9,0.9,0.8999981,0.8999771,0.899887,0.8996157,0.898999,0.8979036,0.8963251,0.8943919,0.8922692,0.8900729,0.887856,0.8856367,0.8834173,0.881198,0.8789786,0.8767592,0.8745399,0.8723204,0.870101,0.8678815,0.865662,0.8634425,0.861223,0.8590108,0.8568352,0.8547729,0.8529662,0.8515789,0.8506919,0.8502394,0.8500615,0.8500098,0.8500002,0.85,0.85,0.85,0.85,0.849997,0.8499713,0.8498671,0.8495658,0.8489047,0.847766,0.8461659,0.8442413,0.8421507,0.8399983,0.8378296,0.8356595,0.8334894,0.8313193,0.8291492,0.8269791,0.824809,0.8226389,0.8204688,0.8182987,0.8161286,0.8139585,0.8117884,0.8096209,0.8074748,0.8054039,0.8035241,0.8019975,0.8009462,0.8003597,0.8001045,0.8000207,0.8000016,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8000023,0.800026,0.8001267,0.8004268,0.8011033,0.8022965,0.8040055,0.8060895,0.8083718,0.8107302,0.8131098,0.8154916,0.8178733,0.8202551,0.8226368,0.8250186,0.8274003,0.829782,0.8321637,0.8345454,0.8369272,0.8393089,0.8416906,0.8440723,0.846454,0.8488357,0.8512174,0.8535992,0.8559809,0.8583626,0.8607444,0.8631261,0.8655079,0.8678897,0.8702715,0.8726533,0.8750351,0.877417,0.8797989,0.8821809,0.884563,0.8869451,0.8893248,0.8916828,0.8939624,0.8960399,0.8977381,0.8989183,0.8995839,0.8998774,0.8999751,0.8999979,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.9,0.8999971,0.8999717,0.8998685,0.8995694,0.8989118,0.8977772,0.8961804,0.8942578,0.8921681,0.890016,0.8878474,0.8856773,0.8835071,0.881337,0.8791669,0.8769968,0.8748267,0.8726566,0.8704864,0.8683163,0.8661462,0.863976,0.8618058,0.8596382,0.8574918,0.8554198,0.8535379,0.8520079,0.8509526,0.8503629,0.8501056,0.850021,0.8500017,0.85,0.85,0.85,0.8499954,0.8499627,0.8498377,0.8494922,0.8487631,0.8475489,0.845888,0.843928,0.8418223,0.8396651,0.8374953,0.8353249,0.8331547,0.8309846,0.8288145,0.8266446,0.8244746,0.8223048,0.820135,0.8179652,0.8157954,0.8136257,0.811456,0.8092904,0.8071514,0.8051009,0.8032645,0.8018053,0.8008293,0.8003038,0.8000841,0.8000154,0.8000009,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8,0.8000007,0.800015,0.8000858,0.8003179,0.8008853,0.8019596,0.8035914,0.8056694,0.8080074,0.8104555,0.8129375,0.8154254,0.8179132,0.820401,0.8228887,0.8253764,0.8278642,0.8303519,0.8328395,0.8353272,0.8378149,0.8403026,0.8427902,0.8452779,0.8477656,0.8502532,0.8527409,0.8552286,0.8577163,0.860204,0.8626917,0.8651794,0.8676671,0.8701549,0.8726427,0.8751305,0.8776184,0.8801063,0.8825943,0.8850823,0.8875704,0.8900587,0.8925471,0.8950356,0.8975244,0.9000134,0.9025026,0.9049918,0.907481,0.9099698,0.9124583,0.9149467,0.9174348,0.919923,0.922411,0.9248991,0.9273872,0.9298752,0.9323632,0.9348512,0.9373392,0.9398272,0.9423152,0.9448032,0.9472912,0.9497792,0.9522672,0.9547551,0.9572431,0.9597311,0.9622191,0.9647071,0.9671951,0.9696831,0.9721711,0.9746591,0.9771472,0.9796353,0.9821234,0.9846116,0.9870998,0.9895819,0.9920295,0.9943651,0.9964379,0.9980616,0.9991272,0.9996879,0.9999162,0.9999855,0.9999994,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0,1.0]};
  function trackRatio(circuit,u) {
    const samples=courseWidths[circuit.id], n=samples.length;
    const f=(u-Math.floor(u))*n, i=Math.floor(f);
    return samples[i]+(samples[(i+1)%n]-samples[i])*(f-i);
  }
  for(const c of CIRCUITS)c.widthAt=u=>trackRatio(c,u);
  function routeLimit(circuit,u) {
    return 11.4*TRACK_XZ_SCALE*PLAN_SCALE*(state.raceStats ? trackRatio(circuit,u) : 1);
  }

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
  // 六大飞行器零件分类库（AX-07R 游隼 · 2.0.1 三种涂装共享五档库存）
  // =========================================================================
  const LIVERIES = [
    { id: 'ion',    label: '离子绿', ready: true, swatch: ['#261E47', '#A3E635'], modelsDir: './game-assets/ax07-v2/ion/models/',        cardsDir: './game-assets/ax07-v2/ion/cards/' },
    { id: 'dive',   label: '俯冲橙', ready: true, swatch: ['#EA580C', '#334155'], modelsDir: './game-assets/ax07-v2/dive/models/',   cardsDir: './game-assets/ax07-v2/dive/cards/' },
    { id: 'arctic', label: '冰川蓝', ready: true, swatch: ['#F8FAFC', '#2563EB'], modelsDir: './game-assets/ax07-v2/arctic/models/', cardsDir: './game-assets/ax07-v2/arctic/cards/' }
  ];

  function raceCard() {
    const spec=state.viewMode==='race' && state.raceSpec;
    return getLiveryDef(spec?.livery || state.activeLivery).cardsDir+'full'+
      (spec?.equipped || state.craftLoadout.equipped).body.slice(-1)+'.webp';
  }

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

  const LEGACY_PARTS = [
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

  // Names from the 2.0.1 manifest. Inventory IDs are shared by all skins.
  const PART_NAMES = [["流线单体壳", "导流侧舱", "双层侧翼", "裂风双肩", "流羽单体壳"],
    ["四叶旋翼", "五叶旋翼", "六叶旋翼", "弯刀七叶", "叶脉五叶"],
    ["封闭电驱", "环肋电驱", "纵鳍电驱", "叠环电驱", "镂空电驱"],
    ["标准电池舱", "三段电池舱", "铜管电池舱", "桥式液冷舱", "蜂巢电池舱"],
    ["短翼套件", "后掠套件", "展翼套件", "折角双翼", "回环翼"],
    ["短筒尾推", "分段尾推", "钛环尾推", "齿冠尾推", "分瓣尾推"]];
  const PARTS_CATALOG = AX07V2.slots.flatMap((cat,i) => PART_NAMES[i].map((name,j) => {
    const level=j+1, id=cat+level;
    const template=LEGACY_PARTS.find(p=>p.id===cat+Math.min(level,3));
    return {...template,cat,id,level,name,brandCode:'T'+level,brand:'AX-07R '+AX07V2.grades[j],
      rarity:['basic','mid','high','partner','eco'][j],
      ...(level>3 ? {price:null,obtain:'preview',reqRaces:0,reqWins:0,
        desc:AX07V2.impact[i]+(level===4?' · 与专业件性能相同':' · 减重 '+[7,4,3,5,3,2][i]+' kg'+(cat==='battery'?' · 强攻额外节电 8%':''))} : {})};
  }));
  let trialParts = {};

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
    const clamp = (v) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(0, Math.min(100, v)) : 100;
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
    camMode: 'manager',       // 外部三档 / 固定第一人称
    shot: 'B',
    showroomYaw: 0.65,
    showroomZoom: 11.2,
    draggingShowroom: false,
    managerYaw: 0.42,
    managerPitch: 0.72,
    ...followDefaults,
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
    inventory: getDefaultInventory(),
    craftLoadout: getDefaultLoadout(),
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
    brakeAge: -1,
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

  function craftStats() {
    return AX07V2.stats(normalizeEquipped(state.craftLoadout.equipped));
  }
  function getCraftBaseTopSpeed() { return craftStats().top; }
  function getPartRarity(item) { return item?.rarity || 'basic'; }

  function getRarityCardStyle(rarity, muted = false) {
    const op = muted ? 'opacity:0.74;' : '';
    if (rarity === 'eco') return 'background:linear-gradient(145deg,#f3fff9,#c5f1de);border-color:#4ab58a;';
    if (rarity === 'partner') return 'background:linear-gradient(145deg,#fff8f8,#ffdade);border-color:#ee7983;';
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

  function getCraftOverallRating() { return craftStats().score; }

  function getDefaultInventory() {
    return {
      ...Object.fromEntries(PARTS_CATALOG.map(p=>[p.id,0])),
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
      raceSpec: state.raceSpec,
      simSpeed: state.simSpeed,
      camMode: state.camMode,
      shot: state.shot,
      ...followAngles(),
      safetyDroneActive: state.safetyDroneActive,
      safetyDroneTimer: state.safetyDroneTimer,
      safetyDroneProgress: state.safetyDroneProgress,
      fastestLapTime: state.fastestLapTime,
      fastestLapPilotId: state.fastestLapPilotId,
      finishCounter: state.finishCounter,
      brakeAge: state.brakeAge,
      rivalPilotId: state.rivalPilotId,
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
        line: p.line ? {...p.line} : null,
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
        serviceDuration: p.serviceDuration,
        liftStart: p.liftStart,
        dnf: p.dnf,
        finished: p.finished,
        finishOrder: p.finishOrder,
        rollout: p.rollout ? {...p.rollout} : null,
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
      craftVersion: '2.0.1',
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
      if (!data.craftVersion) {
        try {
          const backup = STORAGE_KEY + '_pre184';
          if (!localStorage.getItem(backup)) localStorage.setItem(backup,raw);
        } catch (_) {}
      }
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
    trialParts={};
    state.inventory = getDefaultInventory();
    state.craftLoadout = getDefaultLoadout();
    PILOT_ROSTER.forEach(p => { state.seasonPoints[p.id] = 0; });
    pendingRestoredRace = null;
    try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(STORAGE_KEY+'_pre184'); } catch (e) {}
    try {
      if (typeof window.name === 'string' && window.name.startsWith(WIN_NAME_PREFIX)) window.name = '';
    } catch (e) {}
    savePersistentState(false);
    setViewMode('lobby');
    updateSaveIndicator('档案已重置');
  }

  function restoreActiveRaceSnapshot(snap) {
    initRaceGrid(snap.raceSpec || null);
    state.phase = 'racing';
    state.paused = true;
    state.simSpeed = snap.simSpeed || 1;
    state.camMode = snap.camMode === 'race' ? 'race' : 'manager';
    state.shot = ['A','B','C'].includes(snap.shot) ? snap.shot : legacyShot(snap.camHeight);
    restoreFollowAngles(snap);
    syncCameraDockButtons();
    state.safetyDroneActive = !!snap.safetyDroneActive;
    state.safetyDroneTimer = snap.safetyDroneTimer || 0;
    state.safetyDroneProgress = snap.safetyDroneProgress || 0;
    state.fastestLapTime = snap.fastestLapTime || 999;
    state.fastestLapPilotId = snap.fastestLapPilotId || null;
    state.finishCounter = snap.finishCounter || 0;
    state.brakeAge=Number.isFinite(snap.brakeAge)?snap.brakeAge:-1;
    if(state.pilots.some(p=>!p.isPlayer && p.id===snap.rivalPilotId))state.rivalPilotId=snap.rivalPilotId;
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
        line: sp.line ? {...sp.line} : null,
        compound: sp.compound,
        usedCompounds: new Set(sp.usedCompounds || [sp.compound]),
        battery: sp.battery,
        wear: normalizeWear(sp.wear),
        powerUnit: sp.powerUnit,
        pitRequested: sp.pitRequested,
        pitNextComp: sp.pitNextComp,
        inPit: sp.inPit,
        pitPhase: sp.pitPhase || 'none',
        pitProgress: sp.pitProgress || 0,
        pitSubProgress: sp.pitSubProgress || 0,
        pitDockBlend: sp.pitDockBlend || 0,
        pitTimer: sp.pitTimer,
        serviceDuration: sp.serviceDuration,
        liftStart: sp.liftStart,
        dnf: sp.dnf,
        finished: sp.finished,
        finishOrder: sp.finishOrder || 0,
        rollout: sp.rollout ? {...sp.rollout} : null,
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
    // The first frame can precede registry.json. loadMap waits for its configuration.
    if (!window.AF1AssetEngine) return false;
    const cached = window.AF1AssetEngine.getCachedMap(circuitId);
    if (cached) {
      if (fallbackGrp) fallbackGrp.visible = false;
      if (!grp.children.includes(cached)) grp.add(cached);
      applyRaceAtmosphere();
      return true;
    }
    window.AF1AssetEngine.loadMap(circuitId).then((mapRoot) => {
      if (!mapRoot || builtCircuitId !== circuitId || grp.parent !== circuitDynamicGroup) return;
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
      x * TRACK_XZ_SCALE * PLAN_SCALE,
      TRACK_ALT_BASE + (y - 22) * TRACK_Y_SCALE,
      z * TRACK_XZ_SCALE * PLAN_SCALE
    ));
    trackCurve = new THREE.CatmullRomCurve3(ctrlPoints, true, 'catmullrom', 0.5);

    const city=buildCircuitLandmarks(circuit.id);
    city.scale.x*=PLAN_SCALE;city.scale.z*=PLAN_SCALE;
    circuitDynamicGroup.add(city);

    const proceduralTrackGroup = new THREE.Group();
    proceduralTrackGroup.name = 'AF1_ProceduralTrack_' + circuit.id;
    circuitDynamicGroup.add(proceduralTrackGroup);

    const TRACK_RADIUS = 15.0 * TRACK_XZ_SCALE * PLAN_SCALE;
    // Match the loading/fallback tube to the open rails without reducing headroom.
    const tube=new THREE.TubeGeometry(trackCurve,280,TRACK_RADIUS,24,true);
    const vertices=tube.attributes.position, side=new THREE.Vector3(),vtx=new THREE.Vector3();
    for(let i=0;i<=280;i++){
      const u=i/280,mid=trackCurve.getPointAt(u),delta=circuit.widthAt(u)-1;
      side.crossVectors(trackCurve.getTangentAt(u),worldUp).normalize();
      for(let j=0;j<=24;j++){
        const k=i*25+j;
        vtx.fromBufferAttribute(vertices,k).sub(mid);
        vtx.addScaledVector(side,vtx.dot(side)*delta).add(mid);
        vertices.setXYZ(k,vtx.x,vtx.y,vtx.z);
      }
    }
    tube.computeVertexNormals();
    proceduralTrackGroup.add(new THREE.Mesh(
      tube,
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
          c.x + rVec.x * off.r * TRACK_RADIUS * circuit.widthAt(u),
          c.y + off.u * TRACK_RADIUS,
          c.z + rVec.z * off.r * TRACK_RADIUS * circuit.widthAt(u)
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
      ring.scale.x=circuit.widthAt(u);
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

    const S = TRACK_XZ_SCALE * PLAN_SCALE;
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
      trackModel.scale.set(PLAN_SCALE,1,PLAN_SCALE);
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
        clearView.reset();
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

    window.AF1AssetEngine?.loadRegistry('./game-assets/registry.json?v=179');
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

    releaseRaceCraft();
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

  function releaseRaceCraft() {
    for (const rig of craftMeshes.values()) {
      rig.lodSeq=(rig.lodSeq||0)+1;
      rig.lodCtrl?.dispose();
    }
    craftMeshes.clear();
    window.AX07Flight?.clearCache();
  }

  function attachRaceLodToRig(cfg, rig, skinId, detail=false) {
    if (!rig || !window.AF1AutoLOD || !window.AX07Flight) return;
    const spec = cfg.isPlayer && state.viewMode==='race' && state.raceSpec;
    const resolvedSkin = AF1AutoLOD.resolveSkin(spec?.livery || skinId);
    const options = {base:'./game-assets/ax07-v2/',skin:resolvedSkin,forwardZ:true,fadeSeconds:.25,
      equipped:cfg.isPlayer ? (spec?.equipped || normalizeEquipped(state.craftLoadout.equipped)) : [3,3,3,3,3,3],
      focus:detail};
    const {key}=AX07Flight.keyOf(options);
    if (rig.lodLoading && rig.pendingKey===key && (!detail || rig.pendingDetail)) return;
    if (rig.lodLoading && rig.pendingKey!==key) {
      ++rig.lodSeq;
      rig.lodLoading=false;
    }
    if (rig.loadoutKey===key && rig.lodCtrl && (!detail || rig.full)) return;
    if (rig.loadoutKey!==key) rig.fullFailed=false;
    rig.pendingKey=key;
    rig.pendingDetail=detail;
    rig.lodLoading=true;
    const reqSeq = (rig.lodSeq = (rig.lodSeq || 0) + 1);
    AX07Flight.spawnRaceCraft(options).then((lodCtrl) => {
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
      rig.loadoutKey = key;
      rig.lodSkin = resolvedSkin;
      rig.fullFailed = false;
      rig.full = detail;
      const battery = lodCtrl.root.getObjectByName('Battery');
      rig.pack = battery ? { node:battery, y:battery.position.y } : null;
    }).catch((err) => {
      if (rig.lodSeq !== reqSeq) return;
      rig.lodLoading=false;
      rig.fullFailed=detail;
      if (rig.loadoutKey!==key && rig.lodCtrl) {
        rig.lodCtrl.dispose();
        rig.lodCtrl=null;
        rig.loadoutKey=null;
        rig.pack=null;
        rig.full=false;
        rig.legacyVisualNodes.forEach(n=>{n.visible=true;});
      }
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
    if (p0Rig && !mapActive && state.viewMode==='race') {
      attachRaceLodToRig({ id: 'p0', isPlayer: true }, p0Rig, activeLiveryId);
    }
    if (state.viewMode === 'lobby' && lobbyAx07Viewer && equippedCopy && typeof lobbyAx07Viewer.updateLoadout === 'function') {
      lobbyAx07Viewer.updateLoadout({...equippedCopy,...trialParts}, activeLiveryId);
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

  // Open Circuit 04, v176. 256 cyclic stations per circuit, in progress order.
  // Constrained 3D spline fit minimises length + 1380 * integral(curvature^2 ds).
  // Each station stores lateral/vertical displacement (x100), two components of
  // centreline curvature (x1e5), then available speed after a reverse braking pass (x1000).
  const profiles={"sh_bund":[725,133,962,242,821,627,76,752,62,874,527,25,577,3,924,434,-14,449,-4,965,350,-39,359,-3,990,277,-54,295,-2,999,215,-63,246,-1,1000,163,-67,209,0,1000,120,-67,180,1,1000,85,-64,156,1,1000,57,-60,137,1,1000,36,-54,121,2,1000,19,-47,107,2,1000,6,-41,95,2,1000,-3,-34,85,3,1000,-10,-28,76,3,1000,-15,-23,68,3,1000,-18,-18,61,4,1000,-20,-14,54,4,1000,-22,-10,48,4,1000,-23,-7,43,4,1000,-24,-4,38,5,1000,-25,-2,33,5,1000,-27,0,28,5,1000,-29,2,24,6,1000,-32,3,20,6,1000,-36,4,16,7,1000,-40,5,11,7,1000,-45,5,7,8,1000,-51,6,3,8,1000,-58,7,-2,9,1000,-66,7,-7,10,1000,-74,8,-12,11,1000,-84,9,-17,11,1000,-93,9,-23,13,1000,-103,10,-30,14,1000,-113,10,-38,15,1000,-123,10,-46,17,1000,-133,10,-58,18,1000,-142,10,-75,18,1000,-147,9,-91,15,1000,-150,9,-92,13,1000,-149,8,-83,11,1000,-145,7,-71,11,1000,-140,6,-60,10,1000,-132,6,-49,10,1000,-123,5,-39,10,1000,-113,5,-30,10,1000,-103,4,-21,9,1000,-92,4,-12,9,1000,-80,3,-3,9,1000,-69,3,5,9,1000,-56,3,14,9,1000,-44,2,23,9,1000,-31,2,32,9,1000,-17,1,42,9,1000,-2,1,52,9,1000,13,1,63,9,1000,30,0,74,10,1000,49,0,87,10,1000,70,0,101,10,1000,93,-1,116,11,1000,120,-1,134,11,1000,150,0,153,12,1000,184,0,176,12,1000,222,1,202,13,1000,266,2,233,14,1000,315,4,271,15,1000,371,6,316,16,1000,432,9,371,17,1000,498,12,439,19,998,570,16,526,20,988,644,21,638,22,960,718,26,778,24,919,787,31,933,31,876,844,35,1055,48,837,886,38,1127,64,804,914,39,1179,66,778,929,36,1213,57,763,931,30,1216,44,762,920,22,1185,28,773,896,14,1123,12,795,859,5,1038,-3,826,811,-3,939,-15,863,753,-10,836,-26,904,687,-17,735,-35,946,616,-23,639,-42,979,543,-27,551,-47,995,468,-31,471,-52,999,395,-35,399,-56,1000,324,-38,333,-59,1000,257,-41,273,-63,1000,195,-43,218,-67,1000,139,-45,165,-72,1000,91,-46,115,-77,1000,50,-46,67,-82,1000,21,-45,30,-84,1000,4,-42,20,-78,1000,-2,-37,38,-66,1000,1,-33,66,-54,1000,11,-28,90,-46,1000,27,-23,111,-40,1000,47,-19,130,-36,1000,71,-16,148,-33,1000,97,-13,166,-31,1000,127,-11,185,-29,1000,159,-9,205,-28,1000,193,-7,227,-27,1000,230,-7,251,-26,1000,270,-6,278,-26,1000,312,-6,308,-26,1000,356,-7,343,-27,1000,404,-8,382,-27,1000,455,-9,429,-28,1000,509,-10,482,-29,998,565,-12,545,-30,989,623,-14,618,-31,963,681,-16,704,-32,924,738,-18,802,-33,881,793,-20,914,-34,840,842,-21,1036,-33,806,882,-22,1162,-32,778,910,-22,1282,-29,758,922,-21,1368,-29,750,913,-20,1368,-36,761,882,-18,1245,-40,795,831,-16,1055,-33,839,762,-13,872,-24,880,687,-10,721,-16,919,611,-8,601,-10,957,538,-6,505,-6,986,469,-5,428,-3,997,404,-4,366,-1,1000,346,-3,315,1,1000,293,-2,272,2,1000,245,-1,236,3,1000,203,-1,205,4,1000,165,-1,179,5,1000,131,-1,156,5,1000,100,-1,135,6,1000,72,-2,117,6,1000,47,-2,100,7,1000,24,-3,85,8,1000,2,-4,70,8,1000,-19,-6,57,9,1000,-38,-7,44,9,1000,-57,-8,31,10,1000,-75,-10,18,11,1000,-92,-11,5,12,1000,-109,-12,-8,13,1000,-125,-12,-22,14,1000,-139,-12,-36,15,1000,-152,-11,-52,17,1000,-163,-9,-70,18,1000,-170,-4,-89,20,1000,-175,2,-112,23,1000,-175,11,-137,26,1000,-168,23,-157,29,1000,-151,39,-141,33,1000,-127,59,-71,47,1000,-101,84,-5,99,1000,-77,112,19,202,1000,-56,139,23,282,1000,-38,159,24,300,1000,-21,170,25,290,1000,-7,173,26,276,1000,6,172,27,261,1000,16,168,28,246,1000,25,161,29,230,1000,33,152,30,215,1000,39,141,31,199,1000,43,130,32,184,1000,47,118,34,169,1000,49,106,36,154,1000,50,95,37,139,1000,50,83,39,125,1000,49,73,41,112,1000,46,62,44,98,1000,43,52,47,85,1000,38,43,50,72,1000,32,34,53,60,1000,24,26,57,48,1000,15,18,61,36,1000,5,10,67,24,1000,-8,3,73,12,1000,-22,-5,80,1,1000,-38,-12,88,-10,1000,-56,-19,98,-22,1000,-77,-25,106,-33,1000,-100,-32,98,-43,1000,-124,-39,58,-51,1000,-147,-47,17,-59,1000,-165,-55,11,-69,1000,-175,-64,25,-80,1000,-176,-73,45,-92,1000,-169,-82,69,-104,1000,-152,-92,97,-117,1000,-127,-102,130,-131,1000,-90,-111,169,-144,1000,-40,-120,216,-159,1000,22,-127,275,-174,995,99,-133,348,-190,975,191,-137,441,-206,930,298,-139,561,-223,870,417,-137,717,-240,812,548,-132,921,-258,766,686,-123,1183,-275,733,817,-110,1526,-287,705,920,-90,1995,-265,673,976,-63,2473,-173,649,968,-34,2598,-63,651,882,-7,2280,-11,676,720,13,1772,-1,707,512,27,1288,0,744,288,31,898,0,795,66,26,599,0,862,-142,11,365,0,929,-329,-17,171,-2,977,-492,-56,-3,-26,996,-627,-107,-174,-137,1000,-733,-165,-355,-347,1000,-799,-216,-523,-501,1000,-817,-248,-566,-522,1000,-794,-261,-411,-487,1000,-742,-260,-217,-443,1000,-674,-253,-103,-400,1000,-598,-241,-31,-358,1000,-518,-224,30,-319,1000,-439,-204,88,-281,1000,-364,-182,143,-245,1000,-297,-158,195,-212,1000,-241,-135,246,-180,1000,-196,-111,296,-150,1000,-166,-87,345,-122,1000,-154,-64,393,-95,1000,-164,-44,437,-69,1000,-197,-27,442,-44,1000,-244,-9,264,-20,1000,-297,13,-178,1,1000,-337,36,-520,23,1000,-340,60,-490,47,1000,-289,81,-290,74,1000,-193,100,-83,101,1000,-70,116,111,130,999,69,130,303,161,989,219,144,505,194,958,376,159,725,230,906,532,178,966,268,850,674,199,1216,310,799,792,223,1451,354,756,880,247,1630,399,726,934,265,1713,445,711,950,274,1685,490,711,933,267,1561,530,723,885,238,1380,544,743,813,190,1175,456,775],"sz_bay":[920,140,1232,239,801,881,83,1098,33,836,824,32,928,-29,871,757,-8,772,-28,909,686,-34,644,-19,950,614,-50,541,-11,982,543,-59,458,-5,997,476,-64,390,0,1000,413,-64,335,5,1000,355,-62,289,8,1000,302,-56,250,12,1000,253,-50,217,15,1000,209,-43,188,18,1000,169,-35,163,20,1000,133,-28,141,23,1000,99,-20,121,25,1000,69,-13,104,28,1000,41,-7,87,30,1000,14,-1,72,33,1000,-10,5,58,35,1000,-34,11,44,38,1000,-56,16,31,41,1000,-77,21,19,44,1000,-97,26,6,48,1000,-117,30,-7,52,1000,-135,35,-20,56,1000,-153,39,-34,60,1000,-169,43,-48,66,1000,-183,47,-63,71,1000,-195,51,-80,78,1000,-204,54,-97,85,1000,-209,56,-114,92,1000,-209,56,-122,96,1000,-204,55,-115,93,1000,-194,53,-98,85,1000,-181,50,-80,77,1000,-164,46,-63,70,1000,-146,42,-48,63,1000,-125,38,-35,58,1000,-104,34,-22,53,1000,-81,30,-10,48,1000,-58,27,1,44,1000,-33,24,12,41,1000,-8,21,23,37,1000,17,19,34,34,1000,43,17,45,31,1000,71,15,55,28,1000,99,13,67,26,1000,129,12,78,23,1000,160,10,90,21,1000,192,9,103,18,1000,226,8,117,16,1000,263,6,132,13,1000,301,5,148,11,1000,342,3,167,8,1000,386,1,187,5,1000,432,-1,209,1,1000,480,-3,234,-3,1000,531,-6,263,-7,1000,583,-10,296,-12,1000,636,-13,335,-19,1000,690,-18,379,-26,1000,744,-22,431,-35,1000,795,-27,493,-46,1000,841,-32,564,-59,1000,879,-36,642,-73,1000,908,-40,696,-79,1000,924,-41,686,-68,1000,928,-40,636,-53,1000,923,-38,593,-47,1000,913,-36,562,-46,1000,900,-33,535,-46,1000,884,-31,511,-45,1000,866,-29,490,-45,1000,846,-27,472,-45,1000,827,-25,457,-45,1000,809,-24,444,-44,1000,792,-22,434,-44,1000,777,-21,427,-44,1000,764,-21,422,-45,1000,754,-20,420,-45,1000,747,-20,421,-46,1000,744,-21,425,-47,1000,745,-22,432,-48,1000,750,-23,444,-50,1000,759,-25,460,-52,1000,771,-28,480,-55,1000,788,-30,508,-59,998,808,-33,542,-63,990,830,-36,586,-69,973,854,-40,643,-76,952,878,-42,715,-84,934,901,-44,807,-93,919,917,-45,902,-96,906,921,-44,938,-90,901,911,-41,877,-80,913,892,-37,777,-73,937,866,-33,687,-68,961,837,-29,615,-64,980,807,-26,559,-62,992,780,-23,516,-60,998,755,-21,483,-59,1000,734,-19,457,-58,1000,717,-18,438,-58,1000,706,-18,425,-59,1000,699,-19,417,-60,1000,697,-21,413,-62,1000,700,-24,414,-64,1000,708,-28,419,-67,1000,721,-33,429,-71,1000,738,-39,443,-75,1000,759,-46,463,-80,1000,783,-54,489,-86,1000,810,-63,521,-92,1000,838,-72,561,-100,999,866,-82,611,-109,995,892,-91,672,-120,986,914,-99,747,-133,974,929,-105,836,-152,962,932,-107,914,-181,959,920,-105,912,-192,971,889,-96,818,-168,987,844,-84,700,-131,997,791,-71,598,-99,1000,735,-59,518,-75,1000,679,-48,453,-55,1000,624,-38,402,-39,1000,572,-30,359,-27,1000,522,-22,325,-16,1000,478,-16,296,-7,1000,437,-11,272,2,1000,402,-7,253,9,1000,371,-3,236,16,1000,346,1,222,23,1000,326,4,211,30,1000,312,8,201,37,1000,303,13,193,44,1000,301,19,188,52,1000,304,26,183,61,1000,314,35,181,70,1000,331,46,180,81,1000,356,59,181,94,1000,389,75,185,110,1000,431,93,190,129,1000,481,114,200,153,1000,540,136,214,183,1000,611,161,242,225,1000,696,186,342,281,1000,791,209,615,349,1000,873,226,959,399,1000,922,233,1102,405,1000,935,228,1043,378,1000,920,214,920,338,1000,886,194,787,295,1000,835,169,658,253,1000,769,142,535,214,1000,691,115,419,179,1000,601,90,310,147,1000,499,68,203,119,1000,387,50,97,99,1000,264,36,-15,110,1000,128,26,-138,169,999,-18,15,-279,213,989,-176,0,-449,189,957,-343,-24,-662,122,897,-511,-54,-936,36,827,-674,-89,-1286,-68,765,-816,-124,-1705,-188,715,-920,-152,-2135,-302,673,-969,-167,-2451,-350,640,-959,-166,-2490,-284,625,-890,-145,-2193,-157,632,-771,-105,-1726,-48,654,-624,-57,-1290,29,689,-476,-10,-956,79,739,-337,32,-712,110,805,-212,67,-533,129,881,-102,93,-397,139,950,-7,111,-291,144,988,77,123,-203,144,998,150,128,-128,142,1000,217,129,-59,137,1000,281,126,7,130,1000,345,121,74,122,1000,410,114,148,114,1000,478,105,233,104,1000,553,97,337,93,997,634,89,473,83,983,721,81,660,72,942,803,68,927,63,876,870,46,1289,55,807,912,18,1599,45,764,920,-12,1532,23,763,890,-38,1167,-11,776,841,-60,923,-46,766,798,-78,850,-78,743,774,-93,832,-107,737,764,-106,830,-134,746,763,-117,841,-159,753,768,-128,866,-182,750,781,-137,905,-203,740,802,-143,959,-223,729,829,-147,1029,-242,718,858,-149,1114,-259,705,887,-146,1215,-275,693,913,-140,1327,-290,686,932,-129,1443,-304,689,938,-112,1547,-309,697,920,-86,1591,-275,708,871,-51,1483,-170,728,797,-14,1221,-57,764,708,17,942,-9,810,613,37,732,-1,856,520,48,587,0,897,435,49,485,0,938,362,41,410,0,974,299,24,355,0,994,245,-5,312,-3,999,199,-44,279,-32,1000,161,-95,253,-161,1000,129,-153,232,-385,1000,103,-206,215,-532,1000,80,-241,201,-545,1000,62,-257,190,-506,1000,45,-260,181,-460,1000,29,-255,174,-414,1000,14,-245,170,-370,1000,-1,-229,168,-329,1000,-16,-210,169,-289,1000,-33,-189,170,-252,1000,-56,-167,154,-217,1000,-80,-144,81,-186,1000,-99,-121,-31,-157,1000,-107,-99,-81,-129,1000,-105,-76,-57,-102,1000,-91,-55,-15,-75,1000,-68,-34,26,-49,1000,-37,-14,64,-23,1000,1,5,100,2,1000,45,24,137,28,1000,94,44,175,55,1000,148,63,215,82,1000,207,83,259,110,1000,270,103,308,140,1000,337,124,362,172,1000,407,146,424,206,999,480,168,495,243,990,555,191,576,283,966,629,212,668,325,927,701,232,770,371,884,768,250,881,419,846,827,264,996,469,815,875,272,1107,520,790,911,266,1201,567,772,933,240,1267,584,765,937,195,1286,485,774],"cq_8d":[920,131,1109,298,839,876,70,933,79,880,817,15,763,7,910,752,-26,635,3,935,689,-51,540,9,965,630,-64,469,14,989,576,-70,413,19,998,528,-71,370,24,1000,487,-69,336,28,1000,453,-63,309,32,1000,426,-55,287,36,1000,405,-45,270,39,1000,391,-35,256,43,1000,383,-25,246,48,1000,382,-14,238,52,1000,386,-4,233,57,1000,396,7,230,62,1000,412,18,229,68,1000,434,29,230,75,1000,461,41,233,82,1000,495,54,239,90,1000,533,67,247,100,1000,576,80,259,111,1000,625,93,274,124,1000,682,106,295,140,1000,745,120,335,159,1000,810,129,449,181,1000,865,131,663,196,1000,903,123,823,190,1000,920,108,811,163,1000,911,91,712,133,1000,878,74,608,107,1000,829,57,513,86,1000,771,43,429,70,1000,707,32,354,58,1000,638,22,288,48,1000,564,14,228,40,1000,489,8,174,33,1000,411,4,123,28,1000,333,0,74,24,1000,254,-3,27,20,1000,173,-6,-21,17,1000,90,-9,-70,13,1000,5,-11,-122,9,1000,-82,-15,-179,5,1000,-173,-19,-243,0,1000,-267,-24,-315,-7,1000,-364,-31,-399,-17,999,-464,-40,-498,-30,993,-564,-50,-616,-49,970,-662,-64,-755,-75,928,-756,-79,-917,-112,882,-840,-97,-1101,-159,840,-905,-114,-1314,-202,794,-940,-128,-1527,-214,746,-945,-137,-1598,-197,719,-920,-138,-1442,-184,725,-871,-129,-1186,-176,750,-808,-115,-946,-162,784,-746,-96,-751,-145,829,-693,-76,-597,-128,889,-648,-58,-474,-113,950,-612,-41,-375,-100,987,-583,-28,-293,-89,998,-560,-17,-223,-80,1000,-541,-9,-160,-72,1000,-522,-3,-103,-66,1000,-499,0,-46,-61,1000,-469,2,11,-56,1000,-426,2,74,-53,995,-364,0,146,-51,974,-281,-4,234,-50,921,-170,-8,348,-50,842,-28,-15,507,-52,758,153,-25,742,-58,692,382,-40,1110,-71,656,640,-61,1698,-97,639,864,-84,2541,-144,622,994,-105,3335,-208,608,1010,-119,3399,-260,606,920,-122,2638,-256,618,741,-110,1785,-202,633,521,-89,1235,-146,640,317,-68,913,-108,651,160,-52,714,-84,686,44,-39,585,-69,740,-40,-29,496,-58,800,-97,-21,434,-51,855,-127,-14,389,-46,906,-135,-10,357,-43,952,-122,-7,334,-41,984,-94,-6,318,-39,997,-52,-6,308,-38,1000,0,-7,303,-38,1000,61,-9,303,-39,1000,129,-12,307,-40,1000,204,-16,316,-41,1000,283,-20,330,-43,1000,366,-26,350,-46,1000,451,-32,377,-49,1000,537,-39,413,-54,1000,623,-46,462,-59,1000,707,-53,527,-66,1000,784,-59,616,-75,1000,849,-62,735,-86,1000,895,-61,866,-98,1000,919,-57,928,-103,1000,916,-50,859,-93,1000,886,-42,726,-73,1000,839,-32,609,-53,1000,785,-25,523,-39,1000,728,-19,459,-29,1000,669,-14,412,-21,1000,612,-11,376,-15,1000,556,-8,350,-10,1000,503,-6,330,-6,1000,455,-5,316,-2,1000,411,-4,306,2,1000,373,-4,301,5,1000,340,-4,299,8,1000,313,-3,301,11,1000,293,-2,307,15,1000,280,0,317,19,1000,276,4,331,23,1000,281,8,351,28,1000,296,15,377,34,996,322,24,411,42,981,361,36,455,51,948,412,52,513,64,901,476,71,591,80,852,553,94,694,103,810,645,123,837,135,782,747,156,1043,183,758,842,190,1381,261,719,913,219,1883,373,670,944,239,2245,456,644,920,242,2125,437,655,833,223,1705,349,682,706,190,1281,257,707,571,154,950,184,741,448,121,708,132,797,339,93,530,94,871,246,69,398,67,942,168,49,295,46,985,105,33,212,30,998,54,20,142,16,1000,12,8,81,4,1000,-23,-2,25,-7,1000,-56,-12,-30,-18,1000,-88,-22,-85,-30,1000,-123,-34,-143,-43,1000,-165,-47,-208,-57,999,-215,-64,-284,-74,993,-276,-85,-374,-95,966,-350,-109,-487,-123,911,-437,-138,-632,-158,842,-537,-169,-821,-205,778,-645,-202,-1068,-266,725,-756,-233,-1383,-342,685,-854,-255,-1740,-422,657,-920,-260,-2022,-471,642,-938,-241,-2053,-444,645,-911,-204,-1826,-340,670,-847,-157,-1511,-219,710,-754,-108,-1212,-119,753,-646,-60,-960,-41,800,-535,-17,-758,18,856,-426,20,-599,64,917,-323,51,-473,101,969,-228,77,-372,130,993,-142,99,-290,155,999,-62,117,-220,175,1000,10,132,-160,192,1000,78,144,-106,207,1000,142,153,-56,219,1000,203,161,-8,229,1000,264,167,40,236,1000,326,171,89,242,1000,388,174,141,245,1000,454,177,199,247,1000,521,178,264,246,1000,591,179,340,244,1000,661,179,431,241,1000,731,177,541,236,998,798,173,677,231,994,861,166,846,225,982,906,154,1040,219,954,921,136,1187,209,920,900,112,1119,185,914,854,86,852,146,948,796,60,635,104,984,731,37,536,67,998,668,15,483,35,1000,609,-6,443,6,1000,556,-26,413,-21,1000,509,-45,389,-45,1000,467,-62,372,-68,1000,431,-78,360,-90,1000,402,-93,353,-110,1000,380,-106,351,-130,1000,365,-117,352,-150,1000,358,-127,359,-169,1000,359,-134,371,-187,1000,369,-138,388,-205,998,389,-138,413,-223,991,418,-134,446,-240,970,459,-125,491,-257,938,510,-109,552,-266,902,573,-86,634,-240,866,645,-56,748,-149,831,722,-25,910,-50,795,800,1,1144,-8,760,869,16,1439,0,732,913,23,1654,0,720,919,23,1632,0,727,886,17,1439,0,748,827,2,1210,0,778,752,-23,1003,-2,815,668,-58,830,-28,858,580,-105,690,-141,901,492,-160,577,-342,942,408,-210,484,-478,976,328,-242,408,-491,994,255,-256,345,-456,999,188,-258,291,-414,1000,127,-251,246,-372,1000,72,-239,207,-332,1000,22,-223,172,-295,1000,-22,-204,140,-260,1000,-60,-183,111,-227,1000,-93,-163,82,-197,1000,-120,-142,52,-170,1000,-140,-122,19,-145,1000,-152,-104,-17,-124,1000,-154,-86,-41,-106,1000,-145,-69,-34,-87,1000,-123,-52,-1,-65,1000,-91,-35,36,-42,1000,-52,-18,72,-18,1000,-7,-1,105,7,1000,43,17,139,33,1000,99,36,173,60,1000,159,56,210,89,1000,223,77,250,121,1000,292,100,294,155,1000,363,125,344,192,1000,438,150,401,234,999,514,177,468,280,994,592,202,544,330,976,668,226,633,386,941,741,247,733,446,902,808,264,844,509,870,865,273,961,572,844,909,267,1074,629,820,935,238,1167,651,802,939,190,1197,551,807],"zh_coast":[920,140,1174,283,823,880,83,1023,70,857,824,31,850,0,888,761,-10,706,-5,919,696,-37,594,-1,954,632,-53,507,3,983,572,-63,439,6,997,517,-68,385,9,1000,468,-69,342,12,1000,425,-67,306,14,1000,387,-62,277,16,1000,356,-56,253,18,1000,331,-48,232,21,1000,311,-41,215,23,1000,297,-33,200,25,1000,288,-25,188,28,1000,285,-17,178,30,1000,286,-9,169,33,1000,292,-2,162,36,1000,303,6,156,40,1000,319,13,151,44,1000,340,21,148,48,1000,366,29,145,53,1000,397,37,144,59,1000,433,46,144,66,1000,473,55,146,75,1000,520,64,149,85,1000,575,73,160,97,1000,635,81,211,113,1000,695,88,356,130,1000,745,90,535,138,1000,781,87,606,133,1000,798,82,577,120,1000,794,75,522,107,1000,772,66,464,94,1000,736,58,407,81,1000,689,49,352,70,1000,633,40,298,60,1000,569,33,246,51,1000,498,25,196,43,1000,421,19,147,35,1000,340,13,98,28,1000,255,7,50,21,1000,167,2,1,14,1000,77,-3,-49,7,1000,-15,-8,-102,0,1000,-109,-14,-157,-8,1000,-204,-19,-216,-16,1000,-299,-25,-280,-26,1000,-394,-31,-350,-37,1000,-488,-38,-426,-50,1000,-578,-45,-509,-66,1000,-663,-52,-599,-84,1000,-742,-58,-695,-105,997,-816,-62,-806,-125,987,-877,-64,-950,-128,963,-920,-65,-1085,-107,937,-938,-64,-1088,-84,932,-933,-62,-961,-76,954,-911,-57,-804,-73,982,-877,-52,-664,-69,996,-834,-45,-544,-64,1000,-786,-39,-442,-59,1000,-734,-32,-354,-54,1000,-680,-26,-277,-50,1000,-621,-21,-207,-46,1000,-559,-17,-141,-43,1000,-491,-13,-78,-41,1000,-416,-11,-13,-39,1000,-332,-10,56,-37,1000,-236,-11,133,-36,998,-127,-12,224,-36,984,-2,-15,337,-38,944,139,-20,485,-40,878,298,-27,688,-46,810,473,-37,976,-56,758,655,-50,1394,-74,718,814,-65,1970,-103,674,921,-82,2617,-144,632,959,-95,2983,-191,610,920,-102,2708,-218,609,802,-98,2042,-201,618,641,-87,1473,-157,627,479,-73,1107,-116,642,344,-60,872,-88,673,235,-48,714,-69,718,151,-37,605,-55,765,91,-29,527,-46,810,53,-21,471,-39,853,37,-16,430,-34,897,39,-11,401,-30,941,57,-8,380,-26,976,89,-6,367,-24,994,133,-5,360,-22,999,186,-4,358,-20,1000,248,-4,363,-19,1000,316,-4,372,-17,1000,390,-5,388,-16,1000,468,-5,412,-15,1000,547,-6,444,-15,1000,627,-6,488,-14,1000,706,-6,546,-12,1000,781,-6,625,-11,1000,847,-4,730,-8,1000,896,-2,845,-5,1000,922,1,898,-1,1000,927,4,833,2,1000,914,6,715,3,1000,889,8,618,4,1000,855,8,546,5,1000,819,8,493,5,1000,782,7,453,5,1000,746,7,422,5,1000,712,6,399,5,1000,680,5,383,4,1000,653,4,371,4,1000,629,3,364,4,1000,610,3,361,4,1000,596,2,362,4,1000,586,1,366,5,1000,582,1,374,5,1000,583,1,385,5,1000,589,1,401,5,1000,601,1,421,6,1000,618,2,446,7,1000,640,3,477,8,998,668,5,515,9,988,701,7,561,11,967,737,10,617,13,936,775,14,685,16,901,816,18,771,20,872,858,24,908,29,850,897,31,1141,48,830,919,38,1356,70,818,910,42,1349,79,826,871,44,1170,74,854,811,43,965,64,894,739,39,787,54,939,660,34,640,44,977,577,28,519,36,995,495,22,420,29,1000,414,16,337,23,1000,336,10,268,18,1000,262,5,207,13,1000,190,-1,154,9,1000,122,-6,106,5,1000,55,-11,61,1,1000,-10,-16,19,-3,1000,-74,-22,-23,-6,1000,-139,-27,-65,-10,1000,-204,-32,-109,-14,1000,-271,-37,-156,-18,1000,-340,-42,-207,-22,1000,-411,-46,-264,-27,1000,-484,-50,-330,-33,1000,-558,-52,-406,-39,1000,-633,-52,-496,-47,1000,-708,-50,-604,-55,996,-779,-43,-734,-65,982,-843,-32,-887,-70,947,-892,-15,-1059,-49,898,-921,9,-1203,18,852,-927,36,-1242,94,831,-913,60,-1169,135,837,-879,79,-1053,153,861,-829,94,-931,166,894,-769,106,-810,176,934,-700,115,-696,183,971,-625,121,-591,188,993,-545,124,-497,191,999,-462,126,-411,192,1000,-377,125,-334,191,1000,-291,124,-264,188,1000,-204,121,-200,184,1000,-117,118,-139,179,1000,-28,115,-80,173,1000,62,111,-22,166,1000,153,107,38,159,1000,245,104,100,150,1000,339,100,168,142,1000,434,97,245,133,1000,528,94,332,124,1000,619,91,435,114,1000,707,87,558,105,1000,787,80,708,96,1000,857,69,888,87,998,906,54,1080,78,988,921,36,1173,67,972,901,17,1014,51,968,860,-1,734,31,983,813,-16,573,10,996,768,-28,519,-10,1000,725,-38,495,-29,1000,688,-50,479,-48,1000,656,-61,470,-66,999,630,-73,467,-84,996,611,-85,469,-103,988,598,-96,478,-121,974,594,-107,493,-139,956,597,-117,515,-158,936,609,-126,545,-177,914,629,-133,585,-196,890,656,-139,636,-215,864,692,-142,701,-234,836,734,-142,784,-254,807,781,-137,889,-273,782,832,-128,1020,-292,761,881,-112,1182,-302,743,920,-89,1376,-269,726,941,-59,1551,-162,719,938,-27,1575,-53,732,905,1,1402,-8,763,843,19,1158,0,796,764,29,944,0,825,681,31,777,0,859,599,25,647,0,901,520,9,547,0,946,446,-18,467,-3,981,377,-56,404,-36,996,315,-105,353,-174,1000,259,-161,311,-401,1000,208,-212,275,-542,1000,163,-244,245,-549,1000,123,-258,218,-507,1000,87,-260,195,-459,1000,55,-254,175,-413,1000,25,-243,157,-369,1000,-1,-228,142,-327,1000,-24,-209,128,-288,1000,-45,-188,114,-251,1000,-65,-167,99,-218,1000,-82,-146,66,-188,1000,-93,-124,7,-160,1000,-96,-103,-35,-133,1000,-90,-82,-27,-107,1000,-75,-61,7,-80,1000,-50,-42,42,-54,1000,-18,-22,75,-29,1000,20,-3,107,-3,1000,63,15,139,23,1000,111,35,172,51,1000,163,54,207,79,1000,220,75,245,108,1000,281,96,287,140,1000,345,118,334,174,1000,413,140,388,210,1000,483,164,449,250,997,555,188,519,294,984,626,210,599,341,955,696,231,691,392,916,763,250,792,446,879,822,264,901,503,849,873,272,1012,560,825,911,266,1117,612,805,933,240,1200,633,792,937,195,1234,533,796]};
  const lapLength={sh_bund:1954.7,sz_bay:1908.1,cq_8d:2013,zh_coast:1899.1};
  const sideUnit=.68*TRACK_XZ_SCALE*PLAN_SCALE, upUnit=2.3*TRACK_XZ_SCALE;
  const bound=(x,l,h)=>Math.max(l,Math.min(h,x));
  function profileAt(table,u) {
    const s=(u+1)%1*256, i=Math.floor(s), t=s-i;
    function value(k){
      const a=table[((i+255)&255)*5+k],b=table[i*5+k],
            c=table[((i+1)&255)*5+k],d=table[((i+2)&255)*5+k];
      return b+.5*t*((c-a)+t*((2*a-5*b+4*c-d)+t*(3*(b-c)+d-a)));
    }
    return {x:value(0)*.01,y:value(1)*.01,k:value(2)*1e-5,ky:value(3)*1e-5,limit:bound(value(4)*.001,.6,1)};
  }
  function prepareLine(p,table){
    if(p.line)return;
    const ref=profileAt(table,p.progress);
    p.line={x:p.laneOffset*sideUnit-ref.x,y:(p.currentAltVisual-2)*upUnit-ref.y,
      vx:0,vy:0,choice:0,hold:0,review:0};
  }
  // Corridors are relative to the racing line, so a pass can continue across an apex.
  const options=[[0,0],[8.6,0],[-8.6,0],[0,5.8],[0,-5.8],
    [5.8,4.5],[-5.8,4.5],[5.8,-4.5],[-5.8,-4.5]];
  function planPass(p,table,dt) {
    const a=p.line;
    a.review-=dt;
    a.hold=Math.max(0,a.hold-dt);
    if(a.review>0)return;
    a.review=.095;
    const traffic=[];
    for(const o of state.pilots){
      if(o===p||o.inPit||o.finished||o.dnf)continue;
      const gap=((o.progress-p.progress+1.5)%1)-.5;
      const closing=(p.speedKmh-o.speedKmh)/6200;
      const future=gap-closing*.95;
      if(Math.abs(gap)>.045 || (gap>.012 && future>.009) || (gap<-.009 && future<-.008))continue;
      const b=o.line;
      const ahead=gap>0 || (gap===0 && p.gridPos>o.gridPos);
      // First arrival has priority. Account for a rival already committed to a pass.
      const blend=bound(Math.abs(gap)*26,0,.48);
      const [x,y]=options[b.choice];
      traffic.push({x:b.x+(x-b.x)*blend,y:b.y+(y-b.y)*blend,
        weight:(ahead?1:.18)*bound(1.35-46*Math.min(Math.abs(gap),Math.abs(future)),.32,1)});
    }
    if(!traffic.length && !a.hold){a.choice=0;return}
    // Check the corridor now and ahead before committing to a pass. Retain
    // the lateral/vertical acceleration caps and the existing holding time.
    const look=p.progress+.75*p.speedKmh/6200;
    const ref=profileAt(table,look),course=getCurrentCircuit();
    const width=!state.raceStats ? 1 : Math.min(course.widthAt(p.progress),course.widthAt(look));
    const softEdge=16*width;
    let best=Infinity,choice=0;
    for(let j=0;j<options.length;j++){
      const [x,y]=options[j];
      const move=(x-a.x)**2+1.6*(y-a.y)**2;
      const grade=ref.ky*y;
      let cost=.016*move+.03*x*x+.063*y*y+.42*Math.max(0,y)
        +1.45*Math.max(0,Math.abs(x+ref.x)-softEdge)**2+2*Math.max(0,Math.abs(y+ref.y)-7.2)**2
        -16*(x*ref.k+grade);
      if(j!==a.choice)cost+=a.hold>0?7:.65;
      for(const o of traffic){
        const clearance=((x-o.x)/8.4)**2+((y-o.y)/5.55)**2;
        cost+=o.weight*44*Math.max(0,1.1-clearance)**2;
      }
      if(cost<best){best=cost;choice=j}
    }
    if(choice!==a.choice){a.choice=choice;a.hold=.78}
  }
  function steerLine(p,ref,dt){
    const a=p.line;
    let [x,y]=options[a.choice];
    if(p.pitRequested&&p.progress>.79&&p.progress<=.84){
      const join=AF1Motion.smooth(p.progress,.79,.832);
      x-=(x+ref.x)*join;y-=(y+ref.y)*join;
    }
    const rate=a.choice?6:4.3;
    // Integrate lateral thrust and lift with acceleration and speed limits.
    const axis=(key,v,target,vmax,amax)=>{
      const e=a[key]-target,b=a[v]+rate*e;
      const next=(a[v]-rate*b*dt)*Math.exp(-rate*dt);
      const vel=bound(a[v]+bound(next-a[v],-amax*dt,amax*dt),-vmax,vmax);
      a[key]+=(a[v]+vel)*dt*.5;a[v]=vel;
    };
    axis('x','vx',x,13.5,46);axis('y','vy',y,6.4,23);
    p.laneOffset=(ref.x+a.x)/sideUnit;
    p.laneVel=a.vx/sideUnit;
    p.targetLane=(ref.x+x)/sideUnit;
    p.currentAltVisual=2+(ref.y+a.y)/upUnit;
    p.altitude=p.currentAltVisual;
  }
  // The reference and the overlay share one trajectory. Do not lag the aircraft
  // behind the racing line. Look through the apex along the chosen corridor.
  function routePoint(table,u,a,t) {
    u=(u+1)%1;
    const ref=profileAt(table,u);
    const pos=trackCurve.getPointAt(u);
    const dir=trackCurve.getPointAt((u+.005)%1).sub(trackCurve.getPointAt((u+.995)%1));
    const right=dir.cross(worldUp).normalize();
    pos.addScaledVector(right,ref.x+a.x+a.vx*t);
    pos.y+=ref.y+a.y+a.vy*t;
    return pos;
  }

  const rides=new WeakMap();
  function rideFor(p,clock) {
    let r=rides.get(p);
    if(!r || r.route!==trackCurve || clock<r.clock || clock-r.clock>.35) {
      r={route:trackCurve,clock,first:true};
      rides.set(p,r);
    }
    r.dt=clock-r.clock;
    r.clock=clock;
    return r;
  }
  function sightLine(r,p,heading,roll) {
    const u=(p.progress%1+1)%1;
    let yaw=heading, pitch=0;
    if(!p.inPit) {
      const sp=Math.max(145,p.speedKmh)/6200;
      if(!p.rollout && p.line){
        const table=profiles[getCurrentCircuit().id];
        const axis=routePoint(table,u+sp*.23,p.line,.215).sub(routePoint(table,u-sp*.09,p.line,-.085));
        yaw=Math.atan2(axis.x,axis.z);
        pitch=.72*Math.atan2(axis.y,Math.hypot(axis.x,axis.z));
      }else{
        const axis=trackCurve.getPointAt((u+.008)%1).sub(trackCurve.getPointAt((u+.992)%1));
        pitch=.72*Math.atan2(axis.y,Math.hypot(axis.x,axis.z));
      }
    }
    if(r.first) { r.first=false;r.yaw=yaw;r.pitch=pitch;r.roll=0; }
    const delta=Math.atan2(Math.sin(yaw-r.yaw),Math.cos(yaw-r.yaw));
    const cap=(p.inPit?2.85:3.15)*r.dt;
    r.yaw+=Math.max(-cap,Math.min(cap,delta*(-Math.expm1(-r.dt/.082))));
    r.pitch+=(pitch-r.pitch)*(-Math.expm1(-r.dt/.145));
    r.roll+=(roll*.085-r.roll)*(-Math.expm1(-r.dt/.14));
  }

  function getPilot3DTransform(p,r) {
    const safeProg = Number.isFinite(p.progress) ? ((p.progress % 1) + 1) % 1 : 0;
    if (p.inPit && pitEntryCurve && pitExitCurve && pitHubCenter) {
      const bayRig = pitBayRigs.get(p.id);
      const bayTop = bayRig ? bayRig.bayTopPos : pitHubCenter.clone().add(new THREE.Vector3(0, 6, 0));
      const entryEnd = pitEntryCurve.getPointAt(1.0);
      const exitStart = pitExitCurve.getPointAt(0.0);

      if (p.pitPhase === 'entry') {
        const u = Number.isFinite(p.pitProgress) ? Math.max(0, Math.min(1, p.pitProgress)) : 0;
        const pos=pitEntryCurve.getPointAt(u);
        // The survey points of the entry and the race timing line differ by 8-9 units.
        if(u<.26) {
          const shift=trackCurve.getPointAt(.84).sub(pitEntryCurve.getPointAt(0));
          const side=tmpRight.crossVectors(trackCurve.getTangentAt(.84),worldUp).normalize();
          shift.addScaledVector(side,r.lane||0);
          shift.y+=r.height||0;
          pos.addScaledVector(shift,1-AF1Motion.smooth(u,0,.26));
        } else {r.lane=r.height=r.laneSpeed=r.heightSpeed=0;}
        return {pos,tan:pitEntryCurve.getTangentAt(u)};
      }
      if (p.pitPhase === 'approach') {
        const t = Math.max(0, Math.min(1, p.pitSubProgress || 0));
        if (bayRig && bayRig.approachCurve) {
          const c=bayRig.approachCurve, pos=c.getPointAt(t);
          pos.addScaledVector(bayTop.clone().sub(c.getPointAt(1)),AF1Motion.smooth(t,.52,1));
          return {pos,tan:c.getTangentAt(t)};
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
        pos.y += AF1Motion.hover(state.raceElapsed - (p.liftStart ?? state.raceElapsed-1.5));
        const tan = new THREE.Vector3().subVectors(pitHubCenter, bayTop);
        tan.y = 0;
        if (tan.lengthSq() < 1e-4) tan.set(0, 0, 1);
        tan.normalize();
        return { pos, tan };
      }
      if (p.pitPhase === 'exit_funnel') {
        // 获得官方放飞许可后，从正方体上方切入中心蓝色圈并俯冲进入蓝色离开隧道
        const t = Math.max(0, Math.min(1, p.pitSubProgress || 0));
        const flight = AF1Motion.departure(state.raceElapsed - (p.liftStart ?? state.raceElapsed-1.5), t);
        if (bayRig && bayRig.clearCurve) {
          const pos=bayRig.clearCurve.getPointAt(flight.u);
          const from=bayTop.clone();from.y+=4.2;
          pos.addScaledVector(from.sub(bayRig.clearCurve.getPointAt(0)),1-AF1Motion.smooth(flight.u,0,.48));
          pos.y += flight.dy;
          return { pos, tan: bayRig.clearCurve.getTangentAt(flight.u) };
        }
        const ease = AF1Motion.smooth(flight.u);
        const startHover = bayTop.clone();
        startHover.y += 4.2;
        const pos = new THREE.Vector3().lerpVectors(startHover, exitStart, ease);
        pos.y += flight.dy + Math.sin(flight.u * Math.PI) * 2.4;
        const tan = new THREE.Vector3().subVectors(exitStart, startHover);
        if (tan.lengthSq() < 1e-4) tan.set(0, -1, 0);
        tan.normalize();
        return { pos, tan };
      }
      // exit: 蓝色单向玻璃离开隧道（向下加速再爬升汇入主赛道）
      const u = Number.isFinite(p.pitProgress) ? Math.max(0, Math.min(1, p.pitProgress)) : 0;
      const pos=pitExitCurve.getPointAt(u);
      if(u>.77)pos.addScaledVector(trackCurve.getPointAt(.03).sub(pitExitCurve.getPointAt(1)),AF1Motion.smooth(u,.77,1));
      return {pos,tan:pitExitCurve.getTangentAt(u)};
    }
    const pos=trackCurve.getPointAt(safeProg);
    const tan=trackCurve.getPointAt((safeProg+.005)%1).sub(trackCurve.getPointAt((safeProg+.995)%1)).normalize();
    tmpRight.crossVectors(tan,worldUp).normalize();
    const lane=p.laneOffset*sideUnit, height=(p.currentAltVisual-2)*upUnit;
    r.lane=lane;r.height=height;
    pos.addScaledVector(tmpRight,lane);
    pos.y+=height;
    if(!p.rollout && p.line){
      const table=profiles[getCurrentCircuit().id],sp=Math.max(145,p.speedKmh)/6200;
      const before=profileAt(table,safeProg-sp*.09),after=profileAt(table,safeProg+sp*.09);
      const ds=sp*lapLength[getCurrentCircuit().id]*.18;
      const ratio=bound(1-lane*before.k,.66,1.34);
      tan.addScaledVector(tmpRight,(after.x-before.x+.18*p.line.vx)/(ds*ratio));
      tan.y+=(after.y-before.y+.18*p.line.vy)/ds;
      tan.normalize();
    }
    return {pos,tan};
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
    const pulse = 0.5 + 0.5 * Math.sin(state.raceElapsed * 7);

    state.pilots.forEach(p => {
      const rig = craftMeshes.get(p.id);
      if (!rig) return;
      const clock=state.raceElapsed+(state.phase==='finished'?Math.max(0,state.brakeAge-RESULT_DELAY):0);
      const ride=rideFor(p,clock);
      const {pos,tan}=getPilot3DTransform(p,ride);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;

      rig.root.position.copy(pos);
      // Local aircraft attitude is independent from the camera and pilot physics.
      const step=p.poseTime==null ? 0 : Math.max(0,clock-p.poseTime);
      const horizontal=Math.hypot(tan.x,tan.z);
      let heading = horizontal>.12 ? Math.atan2(tan.x,tan.z) : (p.pose?.heading ?? 0);
      if (p.inPit && pitHubCenter) {
        const dock=pitBayRigs.get(p.id)?.bayTopPos;
        if (dock) {
          const out=Math.atan2(dock.x-pitHubCenter.x,dock.z-pitHubCenter.z);
          // Align while descending the vertical shaft, then turn at a fixed handedness.
          if(p.pitPhase==='entry' && p.pitProgress>=.86) {
            const incoming=pitEntryCurve.getTangentAt(.86);
            const from=Math.atan2(incoming.x,incoming.z);
            const delta=Math.atan2(Math.sin(out-from),Math.cos(out-from));
            heading=from+delta*AF1Motion.smooth(p.pitProgress,.86,1);
          } else if(p.pitPhase==='approach') {
            heading=AF1Motion.approachYaw(out,p.pitSubProgress);
          } else if(p.pitPhase==='exit_funnel') {
            const exit=pitExitCurve.getTangentAt(.17);
            const from=out+Math.PI, angle=Math.atan2(exit.x,exit.z)-from;
            heading=from+Math.atan2(Math.sin(angle),Math.cos(angle))*AF1Motion.smooth(p.pitSubProgress);
          } else if(p.pitPhase==='service'||p.pitPhase==='release_wait') {
            heading=out+Math.PI;
          }
        }
      }
      p.pose=AF1Motion.attitude(state.phase==='grid'?null:p.pose,heading,p.speedKmh,step,p.inPit||p.dnf);
      p.poseTime=clock;
      if(p.isPlayer)sightLine(ride,p,heading,p.pose.roll);
      const slope=p.inPit ? 0 : -Math.atan2(tan.y,horizontal);
      rig.model.rotation.set(slope+p.pose.pitch*.35,p.pose.heading,p.pose.roll*.68,'YXZ');

      const targetBrakeAngle = p.isBraking && !p.dnf && !p.inPit ? 0.85 : 0;
      rig.leftBrake.rotation.y += (-targetBrakeAngle - rig.leftBrake.rotation.y) * Math.min(1, dt * 12);
      rig.rightBrake.rotation.y += (targetBrakeAngle - rig.rightBrake.rotation.y) * Math.min(1, dt * 12);

      rig.plumeCone.visible = !p.dnf && !p.inPit && !p.isBraking && p.speedKmh > 55;
      if (rig.plumeCone.visible) {
        rig.plumeCone.scale.set(1, 1, p.pace === 'attack' ? 1.35 : p.pace === 'eco' ? 0.65 : 1.0);
      }

      if (rig.beaconRing) {
        rig.beaconRing.visible = !p.dnf && state.camMode==='manager' && state.shot==='B';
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
        const baseRingY = (bayRig.bay07 || bayRig.distantModel) ? (bayRig.deckLocalY || 2.75) + 0.35 : (bayRig.cubeSize || 10.5) + 1.2;
        bayRig.swapRing.visible = isServicing || isWaitingRelease;
        if (isServicing || isWaitingRelease) {
          const sPulse = 0.88 + pulse * 0.38;
          bayRig.swapRing.scale.setScalar(sPulse);
          bayRig.swapRing.position.y = baseRingY + pulse * (bayRig.bay07 || bayRig.distantModel ? 1.2 : 2.2);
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

          const initial=p.serviceDuration || (p.isPlayer ? 2.2 : 2.05+(1-(p.skill||.9))*2.2);
          const u=isServicing ? 1-p.pitTimer/initial : 0;
          if (rig.lodCtrl?.packs) AX07Flight.service(b7,rig.lodCtrl,u,CRAFT_WORLD_SCALE);
          else AF1Motion.place(b7,rig.pack,u,CRAFT_WORLD_SCALE);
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

    const pilotRig = craftMeshes.get('p0');
    const cockpit = state.camMode==='race';
    const overview = !cockpit && state.shot==='A';
    const close = !cockpit && state.shot==='C';
    const playerInPit = !!playerPilot?.inPit;

    const wrap=$('af1GameCanvasWrap');
    const w=renderer.domElement.clientWidth||1, h=renderer.domElement.clientHeight||1;
    const wide=matchMedia('(min-width:1024px)').matches && !document.body.classList.contains('af1-dir-clean');
    const width=wide ? w*.54 : w;
    const aspect=width/h;
    const center=.5;
    if (wrap.dataset.frame!==String(wide)) {
      wrap.dataset.frame=String(wide);
      wrap.style.setProperty('--cam-x',center*100+'%');
      wrap.style.setProperty('--cam-left',wide?'23%':'0%');
      wrap.style.setProperty('--cam-width',wide?'54%':'100%');
    }
    // Never interpolate world positions across frames. At speed that loses a close subject.
    const target=pilotRig.root.position;
    const dir=window.AF1Director;
    const pitFocus=focusOnPit();
    const orbit=dir?.getOrbitSpeed?.()||0;
    const lens=overview?44:cockpit?93:close?40:49;
    camera.fov=lens;
    camera.near=cockpit?.045:.18;
    camera.up.set(0,1,0);
    const offsetY=overview ? 0 : cockpit ? 0 : close || pitFocus ? .015 : -.105;
    camera.setViewOffset(w,h,w*(.5-center),h*offsetY,w,h);
    camera.updateProjectionMatrix();
    if (overview) {
      // Recompute the plan view after procedural track replacement or circuit change.
      if (planCurve!==trackCurve) {
        planCurve=trackCurve;
        planBox=new THREE.Box3().setFromPoints(trackCurve.getSpacedPoints(256));
        for (const c of [pitEntryCurve,pitExitCurve]) if(c) for(const pt of c.getSpacedPoints(40)) planBox.expandByPoint(pt);
        for (const b of pitBayRigs.values()) planBox.expandByPoint(b.bayTopPos);
        planBox.expandByScalar(36);
      }
      const mid=planBox.getCenter(camCurrentLook);
      const size=planBox.getSize(tmpVec);
      const vertical=Math.max(.48,1-122/h);
      const flip=Math.max(size.z/vertical,size.x/aspect)>Math.max(size.x/vertical,size.z/aspect);
      const span=Math.max((flip?size.z:size.x)/(aspect*.93),(flip?size.x:size.z)/vertical);
      const eye=planBox.max.y+.5*span/Math.tan(lens*Math.PI/360);
      camera.far=Math.max(camera.far,eye+500);
      camera.position.set(mid.x,eye,mid.z);
      camera.up.set(flip?1:0,0,flip?0:-1);
      camera.lookAt(mid);
    } else if(cockpit) {
      const {yaw:a,pitch,roll}=rides.get(playerPilot);
      const gaze=tmpVec.set(Math.sin(a)*Math.cos(pitch),Math.sin(pitch),Math.cos(a)*Math.cos(pitch));
      camera.position.copy(target).addScaledVector(gaze,.23);
      camera.position.y+=.13;
      camera.lookAt(camCurrentLook.copy(camera.position).add(gaze));
      camera.rotateZ(-roll);
      camera.rotateX(-.143);
    } else {
      const axes=pitFocus ? null : followAxes[state.shot];
      if(orbit&&!state.draggingManagerCam) {
        if(axes)state[axes.bearing]+=dt*orbit;
        else state.managerYaw+=dt*orbit;
      }
      if(close && !AF1Graphics.limited() && !AF1Graphics.lowData() && !pilotRig.full && !pilotRig.lodLoading && !pilotRig.fullFailed)
        attachRaceLodToRig(playerPilot,pilotRig,getLiveryDef(state.activeLivery).id,true);
      const focus=camCurrentLook.copy(pitFocus?pitHubCenter:target);
      const distance=SHOTS[state.shot]*Math.max(1,.94/aspect);
      // The director's stationary pit subject retains its world-space orbit.
      if (!axes && gridCurve!==trackCurve) {
        gridCurve=trackCurve;
        const front=trackCurve.getPointAt(.985),rear=trackCurve.getPointAt(.969);
        gridAngle=Math.atan2(front.x-rear.x,front.z-rear.z)+.46;
      }
      // Use the exact yaw rendered this frame, including the line and bay manoeuvre.
      // Do not inherit pitch or bank, or smooth in world space across the +/- pi seam.
      const yaw=axes ? pilotRig.model.rotation.y+Math.PI+state[axes.bearing] : state.managerYaw+gridAngle-.49;
      const pitch=axes ? state[axes.elevation] : Math.max(.22,state.managerPitch-.16);
      const arm=distance*Math.cos(pitch);
      camera.position.set(focus.x+Math.sin(yaw)*arm,focus.y+distance*Math.sin(pitch),focus.z+Math.cos(yaw)*arm);
      camera.lookAt(focus);
    }
    const detail=$('af1DetailState');
    detail.hidden=!close||!!pilotRig.full;
    if(!detail.hidden)detail.textContent=pilotRig.fullFailed?'高清未载入，点 C 重试':'正在载入高清机模…';
    pilotRig.root.visible=!cockpit;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const cssHeight=h;
    const fullAtPx = Math.max(170, Math.min(310, cssHeight * 0.6));
    const secNow = nowMs * 0.001;
    let anyLodMarker = false;

    state.pilots.forEach(pl => {
      const rObj = craftMeshes.get(pl.id);
      if (!rObj || !rObj.lodCtrl) return;
      const lodSt = rObj.lodCtrl.update(camera, cssHeight, secNow, dt, {
        lock: pl.inPit && pl.pitPhase==='service' ? (close && pl.isPlayer && rObj.full ? 3 : 2) : overview ? 0 : pl.isPlayer ? (close && rObj.full ? 3 : 2) : !close && rObj.root.position.distanceToSquared(target)<1600 ? 1 : null,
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
      if (p0BayRig.signMesh) p0BayRig.signMesh.visible = !(playerInPit && !overview);
      if (playerInPit && (cockpit || close)) p0BayRig.swapRing.visible=false;
    }
    // High cameras need the entire course even on stages with short-distance fog.
    const oldFog=scene.fog;
    if(overview) scene.fog=null;
    renderer.render(scene, camera);
    scene.fog=oldFog;
    if(cockpit){
      clearView.draw(camera,playerPilot,w,h,width);
      return;
    }

    const tagEl = $('af1GameTagP0');
    const dotsWrap = $('af1GameOverviewDots');
    const rig = craftMeshes.get('p0');
    if (wrap && tagEl && rig) {
      const w = wrap.clientWidth, h = wrap.clientHeight;
      const isOverviewDots = overview;
      if (dotsWrap) {
        if (isOverviewDots || anyLodMarker) {
          if (dotsWrap.childElementCount !== state.pilots.length) {
            dotsWrap.innerHTML = state.pilots.map(pl =>
              `<div id="af1GameDot_${pl.id}" class="af1-game-overview-dot" style="background:${pl.isPlayer ? '#FFFFFF' : pl.badgeColor}; color:${pl.isPlayer ? '#1D1D1F' : '#FFFFFF'}; border-color:${pl.isPlayer ? '#1D1D1F' : '#FFFFFF'}">${pl.rank}</div>`
            ).join('');
          }
          dotsWrap.classList.remove('hidden');
          dotsWrap.classList.toggle('plan-view',overview);
          state.pilots.forEach(pl => {
            const dEl = $(`af1GameDot_${pl.id}`);
            const rObj = craftMeshes.get(pl.id);
            if (!dEl || !rObj) return;
            if (pl.dnf || (!overview && pl.isPlayer)) { dEl.style.display = 'none'; return; }
            const markerAlpha = isOverviewDots ? 1 : (rObj.lodCtrl ? rObj.lodCtrl.state.marker : 0);
            if (markerAlpha <= 0.02) { dEl.style.display = 'none'; return; }
            const pv = rObj.root.position.clone();
            pv.project(camera);
            if (pv.z > 1 || pv.z < -1 || Math.abs(pv.x)>1 || Math.abs(pv.y)>1) { dEl.style.display = 'none'; }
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

      tagEl.classList.add('hidden');
    }
  }

  // =========================================================================
  // VIEW SWITCHER & 5-CATEGORY PARTS WAREHOUSE RENDERER
  // =========================================================================
  function setViewMode(mode) {
    trialParts={};
    state.viewMode = mode;
    if(mode==='lobby')syncClearView();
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

  // Trial parts are only passed to the local viewer, never to saves, events or the grid.
  function updateTrial() {
    const slots=Object.keys(trialParts);
    const eq={...state.craftLoadout.equipped,...trialParts};
    const stats=AX07V2.stats(eq);
    const bar=$('ax07Spec');
    if (!bar) return;
    bar.innerHTML=slots.length
      ? `<span>试装 · 不参赛</span><b>${stats.score} 分 · ${stats.mass} kg · ${stats.top} km/h</b><button type="button" data-trial="0">复原</button>`
      : `<b>${stats.mass} kg · ${stats.top} km/h</b><button type="button" data-trial="4">试装 T4</button><button type="button" data-trial="5">试装 T5</button>`;
    bar.classList.toggle('trial',!!slots.length);
    if (state.viewMode==='lobby') lobbyAx07Viewer?.updateLoadout(eq,getLiveryDef(state.activeLivery).id);
    document.querySelectorAll('[data-af1-action="trial"]').forEach(btn=>{
      const id=btn.dataset.af1Part, on=Object.values(trialParts).includes(id);
      btn.setAttribute('aria-pressed',String(on));
      btn.textContent=on?'撤下':'试装';
      btn.closest('.ax07-part').classList.toggle('trying',on);
    });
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
          } else if (item.obtain === 'preview') {
            footerHtml = `<button type="button" data-af1-action="trial" data-af1-part="${item.id}" class="arcade-btn arcade-btn-cream">试装</button>`;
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
          <div style="${rarityStyle}" title="${item.name} · ${item.brand} · ${item.desc}" class="ax07-part relative rounded-[14px] border-[1.5px] p-1.5 flex flex-col gap-1 ${eqRing}">
            ${statusBadge}
            <span class="ax07-tier">T${item.level}</span>
            ${renderPartCardArtwork(item, 'h-[68px]', !isOwned && item.level<4)}
            <span class="ax07-label">${AX07V2.grades[item.level-1]} · ${item.name}</span>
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
          <div class="ax07-tiers">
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
    updateTrial();
  }

  // =========================================================================
  // RACE SIMULATION & RULES ENGINE
  // =========================================================================
  function setModalOpen(modalId, open) {
    const el = $(modalId);
    if (!el) return;
    if (modalId === 'af1GameStandingsModal') {
      const arena = $('viewAf1Game').querySelector('.arcade-window');
      if (arena) arena.inert = open;
    }
    if (open) {
      el.classList.remove('hidden'); el.classList.add('flex');
      document.documentElement.classList.add('af1-game-modal-lock');
      if (modalId === 'af1GameStandingsModal') $('af1GameCloseStandings').focus({preventScroll:true});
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
        ppBtn.disabled = false;
        ppBtn.textContent = '查看结算';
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

  function initRaceGrid(spec = {version:'2.0.1',equipped:state.craftLoadout.equipped,livery:state.activeLivery}) {
    trialParts = {};
    state.raceSpec = spec?.version==='2.0.1' ? {
      version:spec.version, equipped:normalizeEquipped(spec.equipped), livery:getLiveryDef(spec.livery).id
    } : null;
    state.raceStats = state.raceSpec ? AX07V2.stats(state.raceSpec.equipped) : null;
    // A resumed pre-184 race keeps the original additive top speed until its finish.
    const raceTop = state.raceStats?.top ?? PART_CATEGORIES.reduce((v,c)=>
      v+(getPartDef(state.craftLoadout.equipped[c.key]).speedAdd||0),275);
    clearView.reset();
    state.camMode='manager';state.shot='B';
    state.managerPitch=.81;state.managerYaw=.49;
    restoreFollowAngles();
    syncCameraDockButtons();
    rebuildTrackForRound(state.round);
    // 若当前预约换电配方与首发相同，自动预选另一种配方方便一键满足 F1 双配方规则
    if (state.pitSelectedComp === state.startCompound) {
      state.pitSelectedComp = state.startCompound === 'soft' ? 'medium' : 'soft';
    }
    state.brakeAge = -1;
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
        baseTopSpeed: cfg.isPlayer ? raceTop : 288 * cfg.skill * getLeagueConfig().aiMult,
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
      setRadio('红灯尚未熄灭！请留意五盏起步灯，熄灭瞬间再点击或按空格键弹射起步！');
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

  // The timing line locks the sporting result. The pose continues on a separate rollout.
  const RESULT_DELAY=2.8, BRAKE_DURATION=6.2;
  const resolved=p=>!p || p.finished || p.dnf;
  function startRollout(p) {
    // Six lateral corridors at two heights, well inside the tube and above traffic.
    // Prefer a corridor near the current lane, separating consecutive finishers.
    const occupied=state.pilots.filter(q=>q!==p && q.rollout).map(q=>q.rollout);
    let chosen=null,cost=Infinity;
    for (const alt of [3.98,4.86]) for (const lane of [-11.25,-6.75,-2.25,2.25,6.75,11.25]) {
      if (occupied.some(s=>s.lane===lane && s.alt===alt)) continue;
      const score=Math.abs(lane-p.laneOffset)+(alt-3.98)*5;
      if (score<cost) {cost=score;chosen={lane,alt};}
    }
    p.rollout={...chosen,age:0,fromLane:p.laneOffset,fromAlt:p.currentAltVisual,initial:p.speedKmh};
    p.pitRequested=false;
    p.wakeState='clean';
    p.isBraking=false;
    p.launchBoostTimer=0;
  }
  function advanceRollout(p,seconds,brakeAge) {
    if (!p.rollout) startRollout(p);
    const s=p.rollout,prev=p.speedKmh;
    s.age+=seconds;
    const u=AF1Motion.smooth(s.age,0,1.65);
    p.laneOffset=s.fromLane+(s.lane-s.fromLane)*u;
    p.currentAltVisual=s.fromAlt+(s.alt-s.fromAlt)*u;
    // Keep moving while waiting. Use the same speed/distance conversion as racing.
    const cruise=Math.min(s.initial,155);
    const freeSpeed=cruise+(s.initial-cruise)*Math.exp(-s.age/3.1);
    const brake=brakeAge<0 ? 0 : .5-.5*Math.cos(Math.PI*Math.min(1,brakeAge/BRAKE_DURATION));
    p.speedKmh=freeSpeed*(1-brake);
    p.isBraking=brake>0 && p.speedKmh>3;
    p.progress=(p.progress+(prev+p.speedKmh)*.5*seconds/6200)%1;
  }
  function lockPilotFinish(p,overshoot=0) {
    if (p.finished || p.dnf) return;
    p.finished=true;
    p.finishOrder=++state.finishCounter;
    p.finishTime=state.raceElapsed-overshoot;
    p.rank=p.finishOrder;
    startRollout(p);
    if(p.isPlayer) {
      showLapBanner('冲线 P'+p.rank+' · '+(p.usedCompounds.size>=2?'双配方达标':'单配方罚时 20 秒'));
      syncPlayerCardUI();
    }
  }
  function updateRollouts(seconds,crossings=[]) {
    const me=state.pilots.find(p=>p.isPlayer);
    const rival=state.pilots.find(p=>p.id===state.rivalPilotId);
    const settled=state.phase==='finished';
    if (state.brakeAge<0 && resolved(me) && resolved(rival)) {
      state.brakeAge=0;
      if(me?.finished) showLapBanner(rival?.dnf?'对手退赛 · 减速中':rival?'双方已冲线 · 减速中':'已冲线 · 减速中');
    } else if (state.brakeAge>=0) {
      if(settled && state.brakeAge>=BRAKE_DURATION)return;
      state.brakeAge=Math.min(BRAKE_DURATION,state.brakeAge+seconds);
    }
    for(const p of state.pilots) {
      if(!p.finished || p.dnf || p.inPit || crossings.some(hit=>hit.p===p))continue;
      advanceRollout(p,seconds,state.brakeAge);
    }
    if(settled || state.brakeAge<RESULT_DELAY)return;
    // Retain the previous fast classification only for the remaining *other* teams.
    const remaining=state.pilots.filter(p=>!resolved(p)).sort((a,b)=>b.totalDistance-a.totalDistance);
    remaining.forEach((ai,i)=>{
      ai.finished=true;
      ai.finishOrder=++state.finishCounter;
      const laps=Math.max(.05,state.totalLaps-Math.max(0,ai.totalDistance));
      ai.finishTime=state.raceElapsed+laps*22+i*.4;
      if(ai.pitRequested)ai.usedCompounds.add(ai.pitNextComp||'medium');
      if(!ai.inPit)startRollout(ai);
    });
    finishRaceAndScore();
  }


  function updateSimulation(dt) {
    if (state.viewMode !== 'race' || state.paused) return;
    const simDt=dt*state.simSpeed;
    if (state.phase==='finished') {
      updateRollouts(simDt);
      return;
    }
    if (state.phase!=='racing') return;
    const crossings=[];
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

    const table=profiles[getCurrentCircuit().id];
    for(const p of state.pilots)if(!resolved(p)&&!p.inPit)prepareLine(p,table);
    for(const p of state.pilots)if(!resolved(p)&&!p.inPit)planPass(p,table,simDt);
    for (let i = 0; i < state.pilots.length; i++) {
      const p = state.pilots[i];
      if (p.dnf || p.finished) continue;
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
            p.serviceDuration = p.pitTimer;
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
            p.liftStart = state.raceElapsed;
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
            p.currentAltVisual=p.altitude=2;p.line=null;
            p.targetLane = 0;
            p.laneVel = 0;
            if (p.lap >= state.totalLaps) crossings.push({p,over:0});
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
        const distGap=(other.progress-p.progress+1)%1;
        if(distGap>.008 && distGap<.042 && Math.abs(p.laneOffset-other.laneOffset)<6.5){
          const dz=p.currentAltVisual-other.currentAltVisual;
          if(Math.abs(dz)<1.35){p.wakeState=dz<-.38?'downwash':'slipstream';break}
        }
      }
      const ref=profileAt(table,p.progress);
      const drsZone=isDrsSegment(p.progress);
      p.isBraking=ref.limit<.94 && !state.safetyDroneActive;
      const paceMult = p.pace === 'attack' ? 1.09 : p.pace === 'eco' ? 0.90 : 1.0;
      const compMult = p.compound === 'soft' ? 1.08 : p.compound === 'hard' ? 0.95 : 1.0;
      const softSagMult = (p.compound === 'soft' && p.battery < 25) ? 0.88 : 1.0;
      // 耐久度归零前不影响飞行器任何竞赛性能；一旦任一部件降为 0 则直接报废无法使用
      const healthMult = 1.0;
      const curCircuit = getCurrentCircuit();
      const straight=curCircuit.straightBias*(drsZone?1.06:.96);
      const load=bound((1-ref.limit)/.4,0,1);
      const opening=profileAt(table,p.progress+p.speedKmh*.19/6200);
      const release=bound((opening.limit-ref.limit)*2.6,0,1);
      const baseCorner=straight+(curCircuit.cornerDrag-straight)*load*(.87-.4*release);
      const wakeAdd = p.wakeState === 'slipstream' ? 24 : p.wakeState === 'downwash' ? -18 : 0;

      let threatCount=0;
      for(const other of state.pilots){
        if(other===p || other.dnf || other.inPit || other.finished)continue;
        const dDist=((other.progress-p.progress+1.5)%1)-.5;
        const dLat=other.laneOffset-p.laneOffset,dAlt=other.currentAltVisual-p.currentAltVisual;
        // A committed parallel pass already pays for its climb and lateral thrust.
        // Reserve emergency avoidance cost for actual intrusion into the safety envelope.
        if(Math.abs(dDist)<.011 && (dLat*sideUnit/6.2)**2+(dAlt*upUnit/4.35)**2<1)threatCount++;
        // 仅在极端被完全夹死的情况下才会发生罕见擦碰
        if (Math.abs(dDist) < 0.0024 && Math.abs(dLat) < 2.1 && Math.abs(dAlt) < 0.52) {
          const pushDir = dLat >= 0 ? -1 : 1;
          p.line.vx+=pushDir*14*sideUnit*simDt;
          if(other.line)other.line.vx-=pushDir*14*sideUnit*simDt;
          p.speedKmh *= (1 - 0.08 * simDt * 10);
          p.wear.body = Math.max(0, p.wear.body - 0.35 * simDt);
          if (p.isPlayer && p.collisionFlash <= 0) {
            p.collisionFlash = 2.8;
            AudioFX.scAlert();
            setRadio(`极限避让擦碰！${p.name} 与 ${other.name} 间距过近发生轻微刮擦，飞控已紧急拉离。`);
          }
        }
      }

      p.avoidTimer=threatCount ? .65 : Math.max(0,(p.avoidTimer||0)-simDt);
      p.isAvoiding=p.avoidTimer>0;
      if (p.collisionFlash > 0) p.collisionFlash = Math.max(0, p.collisionFlash - simDt);
      if (p.offTrackCooldown > 0) p.offTrackCooldown = Math.max(0, p.offTrackCooldown - simDt);

      // 主动避让期间飞控提高瞬时功耗（额外耗电与动力单元微耗）
      if (p.isAvoiding) {
        p.battery = Math.max(0, p.battery - 0.52 * simDt);
        p.powerUnit = Math.max(0, p.powerUnit - 2.6 * simDt);
      }

      // Test the aircraft centre against the local sporting limit, in world units.
      const lateralWorld = Math.abs(p.laneOffset*sideUnit);
      if (lateralWorld > routeLimit(curCircuit,p.progress) && p.offTrackCooldown <= 0) {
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
        p.line.vx += Math.sin(state.raceElapsed * 3.1 + i) * 3.2 * sideUnit * simDt;
      }
      let launchAdd = 0;
      if ((p.launchBoostTimer || 0) > 0) {
        p.launchBoostTimer = Math.max(0, p.launchBoostTimer - simDt);
        launchAdd = 24;
      }

      // Share available thrust between climb, banking and forward acceleration.
      const a=p.line;
      const work=Math.min(1,(a.vx/15)**2+(a.vy/10)**2);
      const length=lapLength[curCircuit.id],forward=Math.max(32,p.speedKmh*length/6200);
      const sample=profileAt(table,p.progress+.002);
      const dx=(sample.x-ref.x)/(.002*length)+a.vx/forward, dy=(sample.y-ref.y)/(.002*length)+a.vy/forward;
      const climb=bound(dy*forward/9,0,1);
      const mod=p.isPlayer && state.raceStats ? AX07V2.apply(state.raceStats,load,climb,p.pace) : null;
      const cornerMult=baseCorner+(mod?.cornerAdd ?? 0);
      let targetKmh = (p.baseTopSpeed * paceMult * compMult * softSagMult * healthMult * cornerMult * penaltyMult) + wakeAdd + weatherSpeedAdd + launchAdd;
      const effort=.035*work+(mod?.climbCost ?? .022*climb)+.48*load*Math.max(0,a.x*ref.k+a.y*ref.ky);
      targetKmh*=1-effort;
      if(state.safetyDroneActive)targetKmh=Math.min(targetKmh,135);
      const follow=targetKmh<p.speedKmh?5.35:(3.85+1.5*release)*(mod?.accel ?? 1);
      p.speedKmh+=(targetKmh-p.speedKmh)*(-Math.expm1(-follow*simDt));
      const prevProg=p.progress;
      // Local arc-length metric. A cut shortens the line, a sideways manoeuvre costs distance.
      const metric=bound(1-ref.k*p.laneOffset*sideUnit-ref.ky*(p.currentAltVisual-2)*upUnit,.68,1.32);
      const progressDelta=(p.speedKmh/6200)*simDt/Math.hypot(metric,dx,dy);
      p.progress = (p.progress + progressDelta) % 1;
      p.totalDistance += progressDelta;
      steerLine(p,profileAt(table,p.progress),simDt);

      if (p.pitRequested && prevProg < 0.84 && p.progress >= 0.84) {
        p.inPit = true;
        p.pitPhase = 'entry';
        p.pitProgress = 0;
        p.pitDockBlend = 0;
        p.progress = 0.84;
        p.pitSubProgress = 0;
        if (p.isPlayer) syncPlayerCardUI();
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
        if (p.lap >= state.totalLaps) {
          // Interpolate within the step, including close finishes at double speed.
          crossings.push({p,over:simDt*p.progress/progressDelta});
          continue;
        }
        p.lap++;
      }

      const compDrain = p.compound === 'soft' ? 1.48 : p.compound === 'hard' ? 0.72 : 1.02;
      const paceDrain = p.pace === 'attack' ? 1.38 : p.pace === 'eco' ? 0.65 : 1.0;
      const scDrainMult = state.safetyDroneActive ? 0.35 : 1.0;
      const weatherDrainMult = state.weatherType === 'windshear' ? 1.20 : state.weatherType === 'tailwind' ? 0.85 : state.weatherType === 'rain' ? 0.92 : 1.0;
      p.battery = Math.max(0, p.battery - compDrain * paceDrain * scDrainMult * weatherDrainMult * 1.15 * simDt * (1+effort) * (mod?.drain ?? 1));

      const wearMult = (p.pace === 'attack' ? 1.4 : p.pace === 'eco' ? 0.65 : 1.0) * scDrainMult;
      p.wear.body     = Math.max(0, p.wear.body     - 0.12 * wearMult * simDt);
      p.wear.rotor    = Math.max(0, p.wear.rotor    - (p.wakeState === 'downwash' ? 0.65 : 0.18) * wearMult * simDt);
      p.wear.drive    = Math.max(0, p.wear.drive    - (p.pace === 'attack' ? 0.32 : 0.15) * wearMult * simDt);
      p.wear.battery  = Math.max(0, p.wear.battery  - 0.18 * compDrain * wearMult * simDt * (mod?.wear ?? 1));
      p.wear.aero     = Math.max(0, p.wear.aero     - (p.isBraking ? 0.45 : 0.14) * wearMult * simDt);
      p.wear.thrust   = Math.max(0, p.wear.thrust   - (p.isBraking ? 0.48 : 0.16) * wearMult * simDt);

      const brokenCat = PART_CATEGORIES.find(c => p.wear[c.key] <= 0);
      if (p.battery <= 0 || brokenCat) {
        p.dnf = true; p.speedKmh = 0;
        const dnfReason = p.battery <= 0 ? '电量耗尽' : `${brokenCat.label}耐久归零报废`;
        deploySafetyDrone(`${p.name} 因${dnfReason}退赛！`);

      }
    }

    crossings.sort((a,b)=>b.over-a.over).forEach(hit=>lockPilotFinish(hit.p,hit.over));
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
    updateRollouts(simDt,crossings);
  }

  function finishRaceAndScore() {
    if (state.phase === 'finished') return;
    state.phase = 'finished';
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
      state.craftLoadout.wear = normalizeWear(p0.wear);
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

    renderRaceResult(p0, rivalP, {p0EarnedPts, p0HasFL, totalEarned, podiumBonus, rivalBonus});
    setModalOpen('af1GameStandingsModal', true);
  }

  // Display only. Reopening the result never scores the race a second time.
  function renderRaceResult(me, rival, {p0EarnedPts, p0HasFL, totalEarned, podiumBonus, rivalBonus}) {
    const outcome = p => p.dnf ? '退赛' : 'P' + p.rank;
    const cards = getLiveryDef(state.raceSpec?.livery || state.activeLivery).cardsDir;
    const wear = PART_CATEGORIES.map(c => Math.max(0, Math.round(me.wear[c.key])));
    const broken = wear.includes(0);
    const total = Math.round(wear.reduce((s,n)=>s+n,0)/wear.length);
    const rule = me.dnf ? '退赛，未计入完赛排名' : me.compoundPenalty
      ? '仅使用一种电池，罚时 +20 秒' : '已满足双配方规则';
    const bonus = [podiumBonus && '领奖台 +' + podiumBonus.toLocaleString(),
      rivalBonus && '击败对手 +' + rivalBonus].filter(Boolean);
    const compounds = ['soft','medium','hard'].filter(c=>me.usedCompounds.has(c));
    $('af1ResultCircuit').textContent = getCurrentCircuit().name;
    $('af1GamePostWearGrid').innerHTML = `
      <div class="af-result-hero">
        <div class="af-result-position">
          <span>zavaEV1 · ${me.dnf?'本站退赛':'最终排名'}</span>
          <strong>${me.dnf?'DNF':outcome(me)}</strong>
          ${rival?`<span>目标对手　<b id="af1ResultRival"></b> · <b>${outcome(rival)}</b></span>`:''}
        </div>
        <img src="${raceCard()}" alt="AX-07R 游隼">
      </div>
      <div class="af-result-stats">
        <div><span>本站积分</span><b>+${p0EarnedPts}</b>${p0HasFL?'<small>含最快圈 +1</small>':''}</div>
        <div><span>入账奖金</span><b>+${totalEarned.toLocaleString()} <small>币</small></b></div>
        <div><span>整机耐久</span><b>${total}%</b></div>
      </div>
      ${bonus.length?`<div class="af-result-bonus">奖金已含${bonus.join(' 币 · ')} 币</div>`:''}
      <div class="af-result-rule" data-alert="${me.dnf||!!me.compoundPenalty}">
        <div aria-label="本站使用的电池">${compounds.map(c=>`<span class="${compRingClass(c)}" title="${compLabel(c)}">${compLetter(c)}</span>`).join('')}</div>
        <strong>${rule}</strong>
      </div>
      <div class="af-result-title"><b>部件耐久</b><span>${broken?'存在报废部件，请回机库更换':podiumBonus?'可回机库领取限定件':'可回机库更换部件'}</span></div>
      <div class="af-result-parts">${PART_CATEGORIES.map((c,i)=>{
        const val=wear[i], part=getPartDef((state.raceSpec?.equipped || state.craftLoadout.equipped)[c.key]);
        return `<div class="af-result-part" title="${c.label} · ${part.name}" data-wear="${val<30?'low':val<60?'mid':'good'}">
          <img src="${cards}${encodeURIComponent(part.id)}.webp" alt="">
          <div><span>${c.shortLabel}</span><b>${val?val+'%':'已报废'}</b>
          <i><i style="width:${val}%"></i></i></div>
        </div>`;
      }).join('')}</div>`;
    if(rival) $('af1ResultRival').textContent = rival.short;
    $('af1GamePostWearGrid').scrollTop = 0;
    $('af1GameNextRoundBtn').disabled = broken;
    $('af1GameFinishToLobbyBtn').classList.toggle('af-result-primary',broken);
    $('af1GameNextRoundBtn').classList.toggle('af-result-primary',!broken);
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
    // Reuse ranking rows. A tenth of a second changing need not rebuild 12 rows.
    while(list.children.length>ranked.length)list.lastElementChild.remove();
    ranked.forEach((p,i) => {
      const gapSec = p.finished && leaderFinishTime > 0
        ? Math.max(0, p.finishTime - leaderFinishTime).toFixed(1)
        : Math.max(0, (leaderDist - p.totalDistance) * 24).toFixed(1);
      const statusStr = p.dnf ? '<span class="text-[#DC2626] font-extrabold">退赛</span>'
        : p.finished ? (p.rank === 1 ? '<span class="text-[#1D1D1F] font-extrabold">完赛</span>' : `<span class="text-[#15803D] font-bold">+${gapSec}s</span>`)
        : p.inPit ? '<span class="text-[#0284C7] font-extrabold">进站</span>'
        : p.rank === 1 ? '<span class="text-[#1D1D1F] font-extrabold">领跑</span>'
        : `<span class="text-[#6E6E73]">+${gapSec}s</span>`;

      const row=list.children[i];
      const key=[p.id,p.rank,p.short,p.color,p.compound,p.isPlayer,state.rivalPilotId].join('|');
      if(row && row._af1Key===key){
        if(row._af1Status!==statusStr){
          row.querySelector('[data-race-gap]').innerHTML=statusStr;
          row._af1Status=statusStr;
        }
        return;
      }
      const rowBg = p.isPlayer ? 'bg-white/55 ring-1 ring-inset ring-[#1D1D1F]/20' : 'bg-transparent';
      const compCol = p.compound === 'soft' ? '#EF4444' : p.compound === 'hard' ? '#94A3B8' : '#EAB308';

      const html=`
        <div class="flex-1 min-h-0 px-3.5 flex items-center justify-between gap-1.5 ${rowBg} af1-game-tabular">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="w-4 text-center font-extrabold ${p.rank <= 3 ? 'text-[#1D1D1F]' : 'text-[#6E6E73]'}">${p.rank}</span>
            <span class="w-1.5 h-3.5 rounded-full shrink-0" style="background:${p.color}"></span>
            <span class="font-bold truncate ${p.isPlayer ? 'text-[#1D1D1F]' : 'text-[#424245]'}">${p.isPlayer ? '★ ' + p.short : p.short}</span>
            ${p.id===state.rivalPilotId?'<span class="af1-duel-label" title="本场目标对手">对手</span>':''}
          </div>
          <div class="flex items-center gap-1.5 text-[11px] shrink-0">
            <span class="w-4 h-4 rounded-full inline-flex items-center justify-center font-black text-[9px] bg-[#1D1D1F]" style="border:2px solid ${compCol}; color:#fff">${compLetter(p.compound)}</span>
            <span class="w-9 text-right" data-race-gap>${statusStr}</span>
          </div>
        </div>
      `;
      if(row)row.outerHTML=html.trim();
      else list.insertAdjacentHTML('beforeend',html.trim());
      list.children[i]._af1Key=key;
      list.children[i]._af1Status=statusStr;
    });

    const coins=$('af1GameCoinsDisplay'), total=state.coins.toLocaleString();
    if(coins.textContent!==total)coins.textContent=total;
  }

  // The main clock follows the battery service only, independently of the
  // whole-stop progress shown in the pit panel. Use simulation time throughout.
  function syncPitClock(p) {
    const clock = $('af1PitClock');
    const swapping = p.pitPhase === 'service';
    const justDone = ['release_wait','exit_funnel','exit'].includes(p.pitPhase)
      && p.liftStart != null && state.raceElapsed - p.liftStart < .85;
    if (!p.inPit || p.finished || p.dnf || (!swapping && !justDone)) {
      clock.hidden = true;
      return;
    }
    const duration = p.serviceDuration || 2.2;
    const remaining = swapping ? Math.min(duration, Math.max(0, p.pitTimer)) : 0;
    const value = swapping ? (Math.ceil(remaining*10 - 1e-8)/10).toFixed(1) : duration.toFixed(1);
    const status = swapping ? 'running' : 'done';
    if (clock.dataset.status !== status) {
      clock.dataset.status = status;
      $('af1PitClockText').textContent = swapping ? '换电剩余' : '换电用时';
    }
    if ($('af1PitSeconds').textContent !== value) $('af1PitSeconds').textContent = value;
    const offset = (100*remaining/duration).toFixed(1);
    const ring = $('af1PitArc');
    if (ring.getAttribute('stroke-dashoffset') !== offset) ring.setAttribute('stroke-dashoffset',offset);
    if (clock.hidden) clock.hidden = false;
  }

  function syncPitProgress(p) {
    // Keep the same phase milestones for every compound, including a queue hold.
    const sub = p.pitSubProgress || 0;
    const t = p.pitProgress || 0;
    const q = state.pitReleaseQueue.indexOf(p.id) + 1;
    let status, progress;
    switch (p.pitPhase) {
      case 'entry': status='驶入通道'; progress=20*t; break;
      case 'approach': status='降落至维修站'; progress=20+12*sub; break;
      case 'service': status='维修站作业中'; progress=32+38*(1-p.pitTimer/(p.serviceDuration||2.2)); break;
      case 'release_wait': status=q>0?'等待放飞 #'+q:'申请放飞'; progress=74; break;
      case 'exit_funnel': status='起飞离站'; progress=74+12*sub; break;
      default: status='驶离通道'; progress=86+14*t;
    }
    const percent = Math.round(Math.max(0, Math.min(100,progress)));
    const label = $('af1GamePitBpLabel');
    if (label.textContent !== status) label.textContent=status;
    const pct = $('af1GamePitBpPct');
    if (pct.textContent !== percent+'%') {
      pct.textContent = percent+'%';
      $('af1GamePitBpBar').style.width = percent+'%';
      $('af1PitTrack').setAttribute('aria-valuenow',String(percent));
    }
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
      b.disabled=p.finished||p.dnf;
      const paceKey = b.dataset.af1Pace;
      const active = paceKey === p.pace;
      const cls = paceKey === 'eco'
        ? (active ? 'af1-game-pace-eco-active' : 'af1-game-pace-eco-idle')
        : paceKey === 'std'
        ? (active ? 'af1-game-pace-std-active' : 'af1-game-pace-std-idle')
        : (active ? 'af1-game-pace-atk-active' : 'af1-game-pace-atk-idle');
      b.className = `af1-game-pace-btn arcade-btn ${cls} py-3 text-sm font-extrabold !rounded-[16px]`;
    });

    // Bind the target to the actual request when restoring an in-progress race.
    const targetComp = (p.inPit || p.pitRequested) ? p.pitNextComp : state.pitSelectedComp;
    document.querySelectorAll('.af1-game-pit-comp').forEach(b => {
      const locked = p.finished || p.dnf || p.inPit;
      const pressed = String(!p.finished && !p.dnf && targetComp === b.dataset.af1Pitcomp);
      if (b.disabled !== locked) b.disabled = locked;
      if (b.getAttribute('aria-pressed') !== pressed) b.setAttribute('aria-pressed', pressed);
    });

    const dock = $('af1PitDock');
    if (dock.dataset.pack !== targetComp) dock.dataset.pack = targetComp;
    const craft = $('af1PitCraft');
    const card=raceCard();
    if (craft.dataset.livery !== card) {
      craft.dataset.livery = card;
      craft.src = card;
    }
    const inStation = p.inPit && !p.dnf && !p.finished;
    $('af1GamePitCompGrid').classList.toggle('hidden',inStation);
    $('af1GamePitBlueprintBox').classList.toggle('hidden',!inStation);
    if (inStation) syncPitProgress(p);
    syncPitClock(p);

    const pitBtn = $('af1GamePitToggleBtn');
    const rival = state.pilots.find(q=>q.id===state.rivalPilotId);
    const mode = p.dnf ? 'dnf' : p.finished ? 'finished' : p.inPit ? 'busy' : p.pitRequested ? 'booked' : 'ready';
    const label = mode==='dnf' ? (resolved(rival)?'已退赛':'退赛 · 等待 '+rival.short)
      : mode==='finished' ? (state.phase==='finished'?'已完赛':!resolved(rival)?'等待 '+rival.short+' 冲线':'冲线减速中')
      : mode==='busy' ? (['release_wait','exit_funnel','exit'].includes(p.pitPhase)?'换电完成':'换电中')
      : mode==='booked' ? '已预约' : '进站换电';
    if (pitBtn.dataset.mode!==mode || $('af1PitAction').textContent!==label) {
      pitBtn.dataset.mode=mode;
      pitBtn.disabled = mode!=='booked' && mode!=='ready';
      pitBtn.setAttribute('aria-pressed', String(mode==='booked'||mode==='busy'));
      $('af1PitAction').textContent=label;
      $('af1PitCancel').hidden=mode!=='booked';
    }
  }

  // VISOR 04 CLEAR. Screen coordinates are local CSS pixels, independent of WebGL DPR.
  const clearView = (() => {
    let active=false, lastTime=-1, owner, matrix, eye, point, origin, position;
    const RED_RANGE=10, MIN_RED_SECONDS=0.8;
    let displayTime=0;
    const samples = new Map(), corners=[];
    function reset() {
      samples.clear();
      displayTime=0;
      owner=null;
      lastTime=-1;
    }
    function enable(on) {
      if (active===on) return;
      active=on;
      reset();
      const hud=$('af1Canopy');
      $('viewAf1Game').classList.toggle('af1-clear',on);
      hud.hidden=!on;
      if(!on) hud.width=1;
    }
    // Project only visible LOD geometry. Share local bounding boxes across clones.
    function frame(rig,cam,fullW,h,left,w) {
      let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
      function meshBounds(o) {
        if(!o.isMesh || !o.geometry?.attributes.position || o.material?.visible===false)return;
        const g=o.geometry;
        if(!g.boundingBox)g.computeBoundingBox();
        const {min,max}=g.boundingBox;
        matrix.multiplyMatrices(cam.matrixWorldInverse,o.matrixWorld);
        // Clip the box edges at the near plane during a close pass.
        let front=0;
        for(let i=0;i<8;i++){
          const v=corners[i];
          v.set(i&1?max.x:min.x,i&2?max.y:min.y,i&4?max.z:min.z).applyMatrix4(matrix);
          if(v.z<=-cam.near && v.z>=-cam.far){include(v);front++}
        }
        if(front>0 && front<8){
          for(let i=0;i<8;i++)for(let bit=1;bit<=4;bit*=2){
            if(i&bit)continue;
            const a=corners[i],b=corners[i+bit];
            if((a.z> -cam.near)===(b.z> -cam.near))continue;
            include(point.lerpVectors(a,b,(-cam.near-a.z)/(b.z-a.z)));
          }
        }
      }
      function include(v){
        point.copy(v).applyMatrix4(cam.projectionMatrix);
        const x=(point.x+1)*fullW*.5-left,y=(1-point.y)*h*.5;
        l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
      }
      if(rig.lodCtrl)rig.lodCtrl.root.traverseVisible(meshBounds);
      else for(const node of rig.legacyVisualNodes)node.traverseVisible(meshBounds);
      return r>0&&l<w&&b>0&&t<h&&r>l&&b>t?[Math.max(0,l),Math.max(0,t),Math.min(w,r),Math.min(h,b)]:null;
    }
    function pick(cam,me,fullW,h,left,w) {
      const now=state.raceElapsed, own=craftMeshes.get(me.id);
      if(!own||me.dnf||state.phase==='finished'){reset();return []}
      if(!matrix){
        matrix=new THREE.Matrix4();
        for(let i=0;i<8;i++)corners.push(new THREE.Vector3());
        [origin,position,eye,point]=Array.from({length:4},()=>new THREE.Vector3());
      }
      origin.setFromMatrixPosition(own.root.matrixWorld);
      const step=now-lastTime, jump=Math.max(1,step*150);
      if(owner!==me||step<0||step>.45||samples.get(me.id)?.pos.distanceTo(origin)>jump)reset();
      const advance=now>lastTime && (!state.paused||!owner);
      if(advance){
        // Count active display seconds, independent of race speed and render cadence.
        if(lastTime>=0)displayTime+=step/(state.simSpeed||1);
        let sample=samples.get(me.id);
        if(!sample)samples.set(me.id,sample={pos:new THREE.Vector3()});
        sample.pos.copy(origin);
        lastTime=now;owner=me;
      }
      const eligible=[];
      for(const p of state.pilots) {
        const rig=craftMeshes.get(p.id);
        if(p===me||p.isPlayer)continue;
        let prev=samples.get(p.id);
        if(p.dnf||!rig?.root.visible){
          // A retired pilot cannot generate a new alert. Finish only the existing
          // on-screen animation at its last bearing, then release the slot.
          if(prev?.pilot===p && prev.redShown && prev.redUntil>displayTime+1e-9){
            eligible.push({...prev.lastArrow,sample:prev,box:null,red:true,held:true,wasRed:true});
          }else samples.delete(p.id);
          continue;
        }
        position.setFromMatrixPosition(rig.root.matrixWorld);
        const dist=origin.distanceTo(position);
        if(!Number.isFinite(dist)){samples.delete(p.id);continue}
        if(!prev||prev.pilot!==p||prev.pos.distanceTo(position)>jump){
          prev={pilot:p,time:now,dist,closing:0,pos:position.clone(),redUntil:0,redShown:false};
          samples.set(p.id,prev);
        }else if(advance && now>prev.time){
          prev.closing=(prev.dist-dist)/(now-prev.time);
          prev.dist=dist;prev.time=now;prev.pos.copy(position);
        }
        const closing=prev.closing;
        const held=prev.redUntil>displayTime+1e-9;
        const wasRed=prev.redShown;
        prev.redShown=false;
        if(!held && (dist<1e-5 || (rig.lodCtrl?.state.marker>=.9999 && dist>18)))continue;
        eye.copy(position).applyMatrix4(cam.matrixWorldInverse);
        // While latched, keep following the same craft without duplicating its box.
        const box=!held && eye.z<2 ? frame(rig,cam,fullW,h,left,w) : null;
        const red=held || (!box && dist<=RED_RANGE);
        if(!box && !red && (dist>18||closing<=.08))continue;
        const angle=Math.atan2(-eye.y+Math.max(0,eye.z)*.51,eye.x);
        eligible.push({box,dist,closing,angle,red,held,wasRed,sample:prev,x:eye.x,y:eye.y,z:-eye.z,
                       rank:dist-1.3*Math.max(0,Math.min(3,closing))});
      }
      // Reserve the two existing cue slots only until each visible alert's minimum expires.
      eligible.sort((a,b)=>Number(b.held)-Number(a.held)||a.rank-b.rank);
      const selected=[];
      for(const q of eligible){
        if(!q.box&&selected.some(v=>!v.box&&Math.cos(v.angle-q.angle)>.978))continue;
        if(q.red){
          if(!q.wasRed && !q.held)q.sample.redUntil=displayTime+MIN_RED_SECONDS;
          q.sample.redShown=true;
          const {angle,x,y,z,dist,closing,rank}=q;
          q.sample.lastArrow={angle,x,y,z,dist,closing,rank};
        }
        selected.push(q);
        if(selected.length===2)break;
      }
      return selected;
    }
    function draw(cam,me,fullW,h,w) {
      if(!active||!me||w<2||h<2)return;
      const canvas=$('af1Canopy');
      const dpr=Math.min(devicePixelRatio||1,AF1Graphics.light()?1.5:2,2048/Math.max(w,h));
      const W=Math.round(w*dpr),H=Math.round(h*dpr);
      if(canvas.width!==W||canvas.height!==H){canvas.width=W;canvas.height=H}
      const ctx=canvas.getContext('2d');
      ctx.setTransform(W/w,0,0,H/h,0,0);ctx.clearRect(0,0,w,h);
      for(const q of pick(cam,me,fullW,h,(fullW-w)*.5,w))visorCue(ctx,w,h,q);
      speedReadout(ctx,w,h,me.speedKmh);
    }
    // Signed closing speed is positive when the 3D distance is shrinking.
    // Positions and thresholds use AF1 world units. No labels are added to targets.
    function visorCue(c,w,h,q){
     const k=Math.max(.64,Math.min(w/1030,h/690)),{x,y,z,box,dist,closing}=q;
     c.save();c.lineCap='round';c.lineJoin='round';
     function trace(color,thickness){
       c.strokeStyle='rgba(2,10,23,.80)';c.lineWidth=(thickness+2.7)*k;c.stroke();
       c.strokeStyle=color;c.lineWidth=thickness*k;c.stroke()
     }
     if(box){
       const [l,t,r,b]=box,p=6*k;
       const X=Math.max(4*k,l-p),Y=Math.max(4*k,t-p),U=Math.min(w-4*k,r+p),V=Math.min(h-4*k,b+p);
       const s=Math.min(15*k,(U-X)*.24,(V-Y)*.35);
       if(s<1){c.restore();return}
       c.beginPath();
       for(let a of [-1,1])for(let d of [-1,1]){
         const xx=a<0?X:U,yy=d<0?Y:V;
         c.moveTo(xx-a*s,yy);c.lineTo(xx,yy);c.lineTo(xx,yy-d*s)
       }
       trace(closing>=0?'#22f279':'#2285ff',2.7);
     }else{
       const near=q.red;
       if(!near&&(dist>18||closing<=.08)){c.restore();return}
       let dx=x,dy=-y;
       if(z<=0)dy+=Math.abs(z)*.51;
       if(Math.abs(dx)+Math.abs(dy)<1e-5)dy=1;
       const angle=Math.atan2(dy,dx),ux=Math.cos(angle),uy=Math.sin(angle);
       const rx=w*.452,ry=h*.391;
       let px=w/2+ux*rx,py=h/2+uy*ry;
       if(Math.abs(px-w/2)<110*k&&py>h*.72)py=Math.min(py,h*.772);
       py=Math.max(py,Math.min(h*.30,48+17*k));
       c.translate(px,py);c.rotate(Math.atan2(uy*ry,ux*rx));
       const col=near?'#ff343c':'#ffda14';
       c.beginPath();c.moveTo(15*k,0);c.lineTo(-9*k,11*k);c.lineTo(-4*k,0);c.lineTo(-9*k,-11*k);c.closePath();
       c.strokeStyle='#1a1b26';c.lineWidth=3.4*k;c.stroke();c.fillStyle=col;c.fill();
       if(near){c.beginPath();c.moveTo(-17*k,-10*k);c.lineTo(-12*k,0);c.lineTo(-17*k,10*k);trace(col,3.1)}
     }
     c.restore()
    }
    function speedReadout(c,w,h,speed){
     if(!Number.isFinite(speed))return;
     const k=Math.max(.5,Math.min(h/720,w/810)),s=String(Math.round(speed));
     c.save();c.translate(w*.5,h-Math.max(.117*h,61*k));c.scale(k,k);
     c.textAlign='center';c.textBaseline='middle';c.lineJoin='round';
     c.shadowBlur=6*k;c.shadowColor='#071323';c.shadowOffsetY=1*k;
     function write(txt,y,size){
       c.font='bold '+size+'px Arial,sans-serif';c.strokeStyle='#0a1a2fbc';c.lineWidth=size>16?3:2.4;
       c.strokeText(txt,0,y);c.fillStyle='#fff';c.fillText(txt,0,y)
     }
     c.save();c.transform(1,0,-.095,1,0,0);write(s,-3,46);c.restore();write('K M / H',28,12);c.restore()
    }
    return {enable,draw,reset};
  })();

  function syncClearView() {
    clearView.enable(state.viewMode==='race' && state.camMode==='race' && !mapActive);
  }
  function syncCameraDockButtons() {
    const dock=$('af1TouchCamera');
    $('af1GameCanvasWrap').classList.toggle('is-pilot-follow',!!followAxes[state.shot] && state.camMode==='manager');
    dock.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.view===state.shot)));
    syncClearView();
    $('af1DetailState').hidden=true;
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

  function selectShot(shot) {
    if (!Object.hasOwn(SHOTS,shot) || state.camMode==='race' || mapActive) return;
    state.shot=shot;
    const rig=craftMeshes.get('p0');
    if (shot==='C'&&rig) rig.fullFailed=false;
    syncCameraDockButtons();
  }
  function setCameraHeight(h) { selectShot(legacyShot(h)); }

  function bindEvents() {
    const dock=$('af1TouchCamera');
    dock.addEventListener('pointerdown',e=>e.stopPropagation());
    dock.addEventListener('click',e=>{
      e.stopPropagation();
      if(e.target.id==='af1CamSwitch') setCameraMode(state.camMode==='race'?'manager':'race');
      else if(e.target.dataset.view) selectShot(e.target.dataset.view);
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
    let lastWheelTime=-Infinity,lastWheelDirection=0;
    wrap.addEventListener('wheel', (e) => {
      if (mapActive) return;
      e.preventDefault();
      if (state.viewMode === 'lobby') {
        state.showroomZoom = Math.max(6.5, Math.min(18, state.showroomZoom + (e.deltaY > 0 ? 1.1 : -1.1)));
      } else if (state.camMode==='manager' && e.deltaY && Math.abs(e.deltaY)>=Math.abs(e.deltaX)) {
        const sign=Math.sign(e.deltaY);
        // A trackpad emits many fractional wheel events per gesture.
        const fine=e.deltaMode===0 && Math.abs(e.deltaY)<70;
        const suppress=fine && sign===lastWheelDirection && e.timeStamp-lastWheelTime<140;
        lastWheelTime=e.timeStamp;lastWheelDirection=sign;
        if(!suppress) {
          const keys=['A','B','C'];
          selectShot(keys[Math.max(0,Math.min(2,keys.indexOf(state.shot)-sign))]);
        }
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
        if(state.shot==='A')return;
        const axes=focusOnPit() ? null : followAxes[state.shot];
        if(axes){
          state[axes.bearing]-=dx*.008;
          state[axes.elevation]=bound(state[axes.elevation]+dy*.006,.22,1.22);
          return;
        }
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

    $('ax07Spec').addEventListener('click',e=>{
      const btn=e.target.closest('[data-trial]');
      if (!btn || state.viewMode!=='lobby') return;
      const tier=Number(btn.dataset.trial);
      trialParts=[4,5].includes(tier) ? Object.fromEntries(AX07V2.slots.map(k=>[k,k+tier])) : {};
      updateTrial();
    });

    // 右窗动态零件操作委托（装备 / 替换受损件 / 购买入库 / 免费领取任务限定件）
    $('af1GamePartsCatalogBody').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-af1-action]');
      if (!btn) return;
      const action = btn.dataset.af1Action;
      const partId = btn.dataset.af1Part;
      const def = getPartDef(partId);
      const loadout = state.craftLoadout;

      if (def.id!==partId || state.viewMode!=='lobby') return;
      if (action==='trial' && def.obtain==='preview') {
        if (trialParts[def.cat]===partId) delete trialParts[def.cat];
        else trialParts[def.cat]=partId;
        updateTrial();
        return;
      }
      if (action === 'equip') {
        const qty = state.inventory[partId] || 0;
        if (qty <= 0) return;
        AudioFX.pitGun();
        const oldId = loadout.equipped[def.cat];
        if (loadout.wear[def.cat] > 0) {
          state.inventory[oldId] = (state.inventory[oldId] || 0) + 1;
        }
        state.inventory[partId] = qty - 1;
        trialParts={};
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
        if (def.obtain!=='buy' || !(def.price>0) || state.coins < def.price) return;
        AudioFX.pitGun();
        state.coins -= def.price;
        state.inventory[partId] = (state.inventory[partId] || 0) + 1;
        savePersistentState();
        syncLobbyUI();
      } else if (action === 'claim') {
        if (state.claimedQuests[partId] || def.obtain==='preview' ||
            !(def.reqWins && state.winsCount>=def.reqWins || def.reqRaces && state.racesCompleted>=def.reqRaces)) return;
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
      trialParts={};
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
      
    });

    $('af1GamePlayPauseBtn').addEventListener('click', () => {
      if(state.phase==='finished'){setModalOpen('af1GameStandingsModal',true);return;}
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
        if (pilot && !pilot.dnf && !pilot.finished) {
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
      if (!pilot || pilot.dnf || pilot.finished || pilot.inPit) return;
      if (pilot.pitRequested) {
        pilot.pitRequested = false;
        setRadio(`${pilot.name} 已取消本圈进站预约，继续留在透明管赛道推进。`);
      } else {
        pilot.pitRequested = true;
        pilot.pitNextComp = state.pitSelectedComp;
        setRadio(`${pilot.name} 收到进站指令！本圈驶入 S5 支道更换【${compLabel(pilot.pitNextComp)}】。`);
      }
      syncPlayerCardUI();
      savePersistentState(state.phase === 'racing');
    });

    $('af1GameCloseStandings').addEventListener('click', () => {
      AudioFX.click();
      setModalOpen('af1GameStandingsModal', false);
      $('af1GamePlayPauseBtn').focus({preventScroll:true});
    });
    $('af1GameStandingsModal').addEventListener('keydown', e => {
      if (e.key === 'Escape') $('af1GameCloseStandings').click();
      if (e.key !== 'Tab') return;
      const first = $('af1GameCloseStandings');
      const last = $('af1GameNextRoundBtn').disabled ? $('af1GameFinishToLobbyBtn') : $('af1GameNextRoundBtn');
      if (e.target === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    });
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
      map ? '省流量模式，保留策略、排名和进站换电。' : 'B、C 镜头可拖动调整跟随角度，点击画面切换第一人称。';
  }
  function useMap(value) {
    const canvas = $('af1GameCanvas');
    if (value && !mapView) mapView = AF1Graphics.createMap($('af1MapCanvas'));
    mapActive = value;
    syncClearView();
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
      releaseRaceCraft();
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
    if (state.viewMode === 'race' && p0Hum?.inPit) syncPitClock(p0Hum);
    const humOn = state.viewMode === 'race' && state.phase === 'racing' && !state.paused && p0Hum && !p0Hum.dnf && p0Hum.speedKmh>0;
    AudioFX.updateMotorHum(humOn, p0Hum ? p0Hum.speedKmh : 0, p0Hum && p0Hum.wakeState === 'slipstream', p0Hum && (p0Hum.launchBoostTimer || 0) > 0);

    const hd = !!window.AF1Director?.isHdMode?.();
    // Let capable touch devices draw at 60 Hz. Keep the low-power tier and map cap.
    const gap = mapActive ? 50 : hd ? 0 : AF1Graphics.limited() ? 32 : AF1Graphics.light() ? 15 : 0;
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
    if (state.viewMode==='lobby' && Object.keys(trialParts).length) {
      trialParts={};
      updateTrial();
    }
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
    return {camMode:state.camMode,shot:state.shot,camHeight:SHOTS[state.shot],
      managerYaw:state.managerYaw,managerPitch:state.managerPitch,
      ...followAngles()};
  }
  function setDirectorCamera(s) {
    if(!s)return;
    state.shot=Object.hasOwn(SHOTS,s.shot)?s.shot:legacyShot(s.camHeight);
    if(Number.isFinite(s.managerYaw))state.managerYaw=s.managerYaw;
    if(Number.isFinite(s.managerPitch))state.managerPitch=s.managerPitch;
    restoreFollowAngles(s);
    setCameraMode(s.camMode);
  }
  function resetDirectorCamera() {
    setDirectorCamera({camMode:'manager',shot:'B',managerYaw:.49,managerPitch:.81});
  }

  window.AF1Game = {
    openEntry(target) {
      if (!isMounted || state.viewMode !== 'lobby') return false;
      if (target==='ax07') { lobbyAx07Viewer?.setExploded?.(true);return true; }
      if (!CIRCUITS.some(c=>c.id===target)) return false;
      if (PART_CATEGORIES.some(c=>Math.round(state.craftLoadout.wear[c.key])<=0)) return false;
      trialParts={};
      state.selectedCircuitId=target;
      syncLobbyUI();
      setModalOpen('af1GamePrepModal',true);
      return true;
    },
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
