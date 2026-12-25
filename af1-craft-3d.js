/* ============================================================================
   AF1 共享 3D 赛机建模与首页展台模块 (af1-craft-3d.js)
   用途：
   1. 提供 window.AF1Craft3D.buildConfig2Craft3D(cfg, isShowcase) 供 AF1 游戏板块调用；
   2. 提供 window.AF1Craft3D.mountHeroShowcase(containerOrId, options) 直接点亮主站
      低空信息站 Hero 卡片中预留的 #af1HeroAircraftShowcaseSlot 展台。
   依赖：Three.js r128 (全局 window.THREE)
   ============================================================================ */
(function (global) {
  'use strict';

  function buildConfig2Craft3D(cfg, isShowcase = false) {
    const root = new THREE.Group();
    const model = new THREE.Group();
    root.add(model);

    const primaryColor = cfg.hex || 0xFACC15;
    const accentColor = cfg.accentHex || (cfg.isPlayer || isShowcase ? 0xDC2626 : 0xF8FAFC);

    // 精细赛车多层材质：金属珠光漆 + 撞色涂装 + 锻造碳纤 + 珍珠白饰线 + 熏黑高光座舱 + 钛合金
    const bodyMat = new THREE.MeshStandardMaterial({ color: primaryColor, metalness: 0.44, roughness: 0.20 });
    const accentMat = new THREE.MeshStandardMaterial({ color: accentColor, metalness: 0.36, roughness: 0.24 });
    const carbonMat = new THREE.MeshStandardMaterial({ color: 0x1E293B, metalness: 0.50, roughness: 0.36 });
    const darkCarbonMat = new THREE.MeshStandardMaterial({ color: 0x0F172A, metalness: 0.55, roughness: 0.30 });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0xF8FAFC, metalness: 0.22, roughness: 0.18 });
    const titaniumMat = new THREE.MeshStandardMaterial({ color: 0xCBD5E1, metalness: 0.82, roughness: 0.20 });
    const canopyMat = new THREE.MeshPhysicalMaterial({
      color: 0x091024, metalness: 0.22, roughness: 0.06, clearcoat: 1.0, clearcoatRoughness: 0.05, transparent: true, opacity: 0.94
    });
    const vfxMat = new THREE.MeshBasicMaterial({
      color: (cfg.isPlayer || isShowcase) ? 0xEAB308 : 0x94A3B8,
      transparent: true,
      opacity: (cfg.isPlayer || isShowcase) ? 0.94 : 0.48
    });
    const ledWhiteMat = new THREE.MeshBasicMaterial({ color: 0xE0F2FE });
    const ledRedMat = new THREE.MeshBasicMaterial({ color: 0xEF4444 });

    // 1) F1 流线型收腰单体壳机身（抛弃方块与简单圆锥：顶部流线侧剖面 + 前部渐收鼻锥）
    const spineShape = new THREE.Shape();
    spineShape.moveTo(-2.12, -0.14);
    spineShape.lineTo( 1.25, -0.16);
    spineShape.quadraticCurveTo(2.25, -0.15, 2.86, -0.05); // 低俯鼻锥尖端
    spineShape.quadraticCurveTo(2.45,  0.09, 1.38,  0.22); // 流线鼻梁
    spineShape.quadraticCurveTo(0.72,  0.34, 0.15,  0.35); // 座舱前眉
    spineShape.lineTo(-0.34, 0.57);                        // 顶置进气防滚架 (Airbox)
    spineShape.quadraticCurveTo(-1.12, 0.46, -1.96, 0.20); // 引擎盖收尾溜背
    spineShape.lineTo(-2.12, 0.06);
    spineShape.closePath();

    const spineGeo = new THREE.ExtrudeGeometry(spineShape, {
      depth: 0.44,
      bevelEnabled: true,
      bevelSegments: 4,
      steps: 1,
      bevelSize: 0.11,
      bevelThickness: 0.14
    });
    spineGeo.rotateY(-Math.PI / 2);
    spineGeo.translate(0.22, 0, 0);
    model.add(new THREE.Mesh(spineGeo, bodyMat));

    // 鼻锥顶部流线撞色涂装带（精确贴合鼻梁斜坡）+ 珍珠白中线 + 钛合金空速管
    const noseStripe = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.035, 1.65), accentMat);
    noseStripe.position.set(0, 0.22, 1.82);
    noseStripe.rotation.x = 0.11;
    model.add(noseStripe);

    const noseCenterLine = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.04, 1.58), trimMat);
    noseCenterLine.position.set(0, 0.23, 1.82);
    noseCenterLine.rotation.x = 0.11;
    model.add(noseCenterLine);

    const pitot = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.022, 0.40, 8).rotateX(Math.PI / 2), titaniumMat);
    pitot.position.set(0, -0.03, 3.04);
    model.add(pitot);

    // 2) 文丘里碳纤底板 (Venturi Floor) — 前宽后收梯形轮廓 + 3 片尾部扩散器导流片
    const floorShape = new THREE.Shape();
    floorShape.moveTo(-0.82, -1.75);
    floorShape.lineTo(-0.88,  0.55);
    floorShape.lineTo(-0.56,  1.25);
    floorShape.lineTo( 0.56,  1.25);
    floorShape.lineTo( 0.88,  0.55);
    floorShape.lineTo( 0.82, -1.75);
    floorShape.closePath();

    const floorGeo = new THREE.ExtrudeGeometry(floorShape, { depth: 0.055, bevelEnabled: true, bevelSegments: 2, bevelSize: 0.02, bevelThickness: 0.015 });
    floorGeo.rotateX(Math.PI / 2);
    const undertray = new THREE.Mesh(floorGeo, darkCarbonMat);
    undertray.position.set(0, -0.20, 0);
    model.add(undertray);

    [-0.86, 0.86].forEach(sx => {
      const edgeTrim = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.05, 2.25), accentMat);
      edgeTrim.position.set(sx, -0.21, -0.58);
      model.add(edgeTrim);
    });

    [-0.36, 0, 0.36].forEach(dx => {
      const diffFin = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.18, 0.62), carbonMat);
      diffFin.position.set(dx, -0.20, -1.78);
      model.add(diffFin);
    });

    // 3) F1 可乐瓶收腰侧箱 (Coke-Bottle Sculpted Sidepods) — 曲面挤出成型，彻底告别方块感
    const podPlan = new THREE.Shape();
    podPlan.moveTo(0.28,  0.88); // 前进气口内沿
    podPlan.lineTo(0.84,  0.76); // 前进气口外沿
    podPlan.quadraticCurveTo(0.92,  0.10, 0.72, -0.78); // 侧箱饱满中段
    podPlan.quadraticCurveTo(0.56, -1.35, 0.30, -1.78); // 可乐瓶极速收腰尾部
    podPlan.lineTo(0.24, -1.78);
    podPlan.closePath();

    const podGeoR = new THREE.ExtrudeGeometry(podPlan, { depth: 0.24, bevelEnabled: true, bevelSegments: 3, bevelSize: 0.07, bevelThickness: 0.08 });
    podGeoR.rotateX(-Math.PI / 2);

    [-1, 1].forEach(side => {
      const podHolder = new THREE.Group();
      const podMesh = new THREE.Mesh(podGeoR, bodyMat);
      if (side === -1) podMesh.scale.x = -1;
      podMesh.position.set(0, -0.14, 0);
      podHolder.add(podMesh);

      // 侧箱肩部动感撞色流线饰条
      const stripeMesh = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.055, 1.55), accentMat);
      stripeMesh.position.set(side * 0.74, 0.11, -0.18);
      stripeMesh.rotation.y = side * -0.14;
      podHolder.add(stripeMesh);

      // 侧箱前置深色散热进气道 + 珍珠白上唇导流片
      const intakeCavity = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.22, 0.12), darkCarbonMat);
      intakeCavity.position.set(side * 0.58, -0.02, 0.85);
      intakeCavity.rotation.y = side * -0.16;
      podHolder.add(intakeCavity);

      const intakeLip = new THREE.Mesh(new THREE.BoxGeometry(0.50, 0.045, 0.20), trimMat);
      intakeLip.position.set(side * 0.58, 0.12, 0.86);
      intakeLip.rotation.y = side * -0.16;
      podHolder.add(intakeLip);

      // 侧箱前缘破风扰流板 (Bargeboard Strake)
      const barge = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.25, 0.48), carbonMat);
      barge.position.set(side * 0.90, -0.06, 0.88);
      barge.rotation.y = side * 0.24;
      podHolder.add(barge);

      model.add(podHolder);
    });

    // 4) 熏黑泪滴座舱 + F1 钛合金 Halo 防护环 + 顶置风道进气口 & T-Cam 摄像机
    const canopyGeo = new THREE.SphereGeometry(0.40, 18, 12);
    canopyGeo.scale(0.84, 0.62, 2.15);
    const canopy = new THREE.Mesh(canopyGeo, canopyMat);
    canopy.position.set(0, 0.34, 0.30);
    model.add(canopy);

    const haloCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.34, 0.37, -0.20),
      new THREE.Vector3(-0.33, 0.49,  0.46),
      new THREE.Vector3( 0.00, 0.52,  0.96),
      new THREE.Vector3( 0.33, 0.49,  0.46),
      new THREE.Vector3( 0.34, 0.37, -0.20)
    ]);
    model.add(new THREE.Mesh(new THREE.TubeGeometry(haloCurve, 22, 0.04, 8, false), titaniumMat));

    const haloPillar = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.038, 0.28, 8), titaniumMat);
    haloPillar.position.set(0, 0.37, 0.98);
    haloPillar.rotation.x = 0.28;
    model.add(haloPillar);

    const airboxHole = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.15, 0.10), darkCarbonMat);
    airboxHole.position.set(0, 0.56, -0.26);
    model.add(airboxHole);

    const tCamStem = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.16, 0.07), carbonMat);
    tCamStem.position.set(0, 0.70, -0.35);
    model.add(tCamStem);
    const tCamBar = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.05, 0.075), accentMat);
    tCamBar.position.set(0, 0.78, -0.35);
    model.add(tCamBar);

    // 5) 后掠式多片 F1 前翼 (Swept Multi-Element Front Wing) + 弯折端板 + LED 航行灯
    const fwGroup = new THREE.Group();
    fwGroup.position.set(0, -0.16, 2.48);

    [-1, 1].forEach(side => {
      // 左右后掠主翼片
      const mainBlade = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.045, 0.38), carbonMat);
      mainBlade.position.set(side * 0.58, 0, -0.06);
      mainBlade.rotation.y = side * -0.14;
      fwGroup.add(mainBlade);

      // 二级上扬襟翼（车身主色）
      const flap1 = new THREE.Mesh(new THREE.BoxGeometry(1.02, 0.038, 0.22), bodyMat);
      flap1.position.set(side * 0.60, 0.06, -0.16);
      flap1.rotation.x = 0.26;
      flap1.rotation.y = side * -0.14;
      fwGroup.add(flap1);

      // 三级珍珠白高速襟翼边
      const flap2 = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.032, 0.12), trimMat);
      flap2.position.set(side * 0.62, 0.12, -0.24);
      flap2.rotation.x = 0.34;
      flap2.rotation.y = side * -0.14;
      fwGroup.add(flap2);

      // 前翼外侧雕塑端板 + 白色 LED 航行灯
      const ep = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.24, 0.54), accentMat);
      ep.position.set(side * 1.16, 0.08, -0.14);
      fwGroup.add(ep);

      const drl = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.045, 0.16), ledWhiteMat);
      drl.position.set(side * 1.16, 0.10, 0.08);
      fwGroup.add(drl);
    });
    model.add(fwGroup);

    // 6) 后掠斜切鲨鱼鳍 (Swept Dorsal Shark Fin) + 双层鹅颈式 F1 尾翼 (DRS Rear Wing)
    const finShape = new THREE.Shape();
    finShape.moveTo(-1.95, 0.22);
    finShape.lineTo(-0.36, 0.56);
    finShape.lineTo(-0.36, 0.68);
    finShape.lineTo(-1.82, 0.62);
    finShape.lineTo(-2.05, 0.36);
    finShape.closePath();
    const finGeo = new THREE.ExtrudeGeometry(finShape, { depth: 0.045, bevelEnabled: false });
    finGeo.rotateY(-Math.PI / 2);
    finGeo.translate(0.0225, 0, 0);
    model.add(new THREE.Mesh(finGeo, bodyMat));

    const finTopEdge = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.045, 1.46), trimMat);
    finTopEdge.position.set(0, 0.65, -1.09);
    finTopEdge.rotation.x = 0.04;
    model.add(finTopEdge);

    const rwGroup = new THREE.Group();
    rwGroup.position.set(0, 0.78, -2.02);

    const rwMain = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.05, 0.32), carbonMat);
    rwGroup.add(rwMain);
    const rwUpper = new THREE.Mesh(new THREE.BoxGeometry(1.74, 0.045, 0.22), bodyMat);
    rwUpper.position.set(0, 0.16, -0.06);
    rwUpper.rotation.x = 0.28;
    rwGroup.add(rwUpper);
    const rwLip = new THREE.Mesh(new THREE.BoxGeometry(1.74, 0.025, 0.05), trimMat);
    rwLip.position.set(0, 0.21, -0.15);
    rwGroup.add(rwLip);

    // 切角式 F1 尾翼端板
    const epShape = new THREE.Shape();
    epShape.moveTo(-0.26, -0.24);
    epShape.lineTo( 0.24, -0.10);
    epShape.lineTo( 0.24,  0.26);
    epShape.lineTo(-0.26,  0.26);
    epShape.closePath();
    const epGeo = new THREE.ExtrudeGeometry(epShape, { depth: 0.05, bevelEnabled: true, bevelSegments: 2, bevelSize: 0.01, bevelThickness: 0.01 });
    epGeo.rotateY(-Math.PI / 2);

    [-0.89, 0.89].forEach(rx => {
      const rEp = new THREE.Mesh(epGeo, accentMat);
      rEp.position.set(rx + 0.025, 0.02, 0);
      rwGroup.add(rEp);
    });
    [-0.20, 0.20].forEach(px => {
      const pylon = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.44, 0.20), carbonMat);
      pylon.position.set(px, -0.22, 0.06);
      rwGroup.add(pylon);
    });
    model.add(rwGroup);

    const rainLight = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.16, 0.05), ledRedMat);
    rainLight.position.set(0, -0.06, -2.26);
    model.add(rainLight);

    // 7) 双侧碳纤可动红色减速板 (Split Airbrakes — 刹车时自动外展)
    const brakeMat = new THREE.MeshStandardMaterial({ color: 0xEF4444, emissive: 0x991B1B, emissiveIntensity: 0.42, metalness: 0.3, roughness: 0.26 });
    const leftBrake = new THREE.Group();
    leftBrake.position.set(-0.52, 0.16, -0.82);
    const lFlap = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.38, 0.92), brakeMat);
    lFlap.position.set(0, 0, -0.42);
    leftBrake.add(lFlap);
    model.add(leftBrake);

    const rightBrake = new THREE.Group();
    rightBrake.position.set(0.52, 0.16, -0.82);
    const rFlap = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.38, 0.92), brakeMat);
    rFlap.position.set(0, 0, -0.42);
    rightBrake.add(rFlap);
    model.add(rightBrake);

    // 8) 前后掠翼型碳纤悬臂 + 四水平导流涵道旋翼（静态透明气动桨盘，零旋转负载）
    const rotorSpecs = [
      { x: -1.80, z:  1.14, sweep: -0.26 },
      { x:  1.80, z:  1.14, sweep:  0.26 },
      { x: -1.88, z: -1.06, sweep:  0.24 },
      { x:  1.88, z: -1.06, sweep: -0.24 }
    ];
    const blurDiscGeo = new THREE.CircleGeometry(0.60, 26).rotateX(-Math.PI / 2);
    const blurDiscMat = new THREE.MeshBasicMaterial({ color: 0xE2E8F0, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false });
    const innerHubGeo = new THREE.CylinderGeometry(0.14, 0.17, 0.18, 12);
    const outerDuctGeo = new THREE.TorusGeometry(0.68, 0.082, 10, 28).rotateX(Math.PI / 2);
    const innerLipGeo = new THREE.TorusGeometry(0.62, 0.030, 8, 26).rotateX(Math.PI / 2);
    const haloGeo = new THREE.TorusGeometry(0.71, 0.034, 8, 28).rotateX(Math.PI / 2);

    rotorSpecs.forEach(({ x: rx, z: rz, sweep }) => {
      const armLen = Math.abs(rx) - 0.56;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(armLen, 0.08, 0.26), carbonMat);
      arm.position.set(Math.sign(rx) * (0.50 + armLen * 0.5), -0.02, rz * 0.85);
      arm.rotation.y = sweep;
      model.add(arm);

      const armCap = new THREE.Mesh(new THREE.BoxGeometry(armLen * 0.72, 0.035, 0.12), bodyMat);
      armCap.position.set(Math.sign(rx) * (0.52 + armLen * 0.48), 0.035, rz * 0.85);
      armCap.rotation.y = sweep;
      model.add(armCap);

      const duct = new THREE.Mesh(outerDuctGeo, darkCarbonMat);
      duct.position.set(rx, 0.02, rz);
      model.add(duct);

      const lip = new THREE.Mesh(innerLipGeo, trimMat);
      lip.position.set(rx, 0.09, rz);
      model.add(lip);

      const halo = new THREE.Mesh(haloGeo, vfxMat);
      halo.position.set(rx, 0.11, rz);
      model.add(halo);

      const stator1 = new THREE.Mesh(new THREE.BoxGeometry(1.24, 0.036, 0.045), titaniumMat);
      stator1.position.set(rx, -0.03, rz);
      model.add(stator1);
      const stator2 = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.036, 1.24), titaniumMat);
      stator2.position.set(rx, -0.03, rz);
      model.add(stator2);

      const disc = new THREE.Mesh(blurDiscGeo, blurDiscMat);
      disc.position.set(rx, 0.04, rz);
      model.add(disc);

      const hub = new THREE.Mesh(innerHubGeo, titaniumMat);
      hub.position.set(rx, 0.05, rz);
      model.add(hub);

      const hubCap = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.15, 12), accentMat);
      hubCap.position.set(rx, 0.19, rz);
      model.add(hubCap);
    });

    // 9) 尾部矢量变距反推涵道推进器 (Rear Variable-Pitch Pusher Nacelle)
    const tailOuter = new THREE.Mesh(new THREE.CylinderGeometry(0.54, 0.62, 0.54, 22, 1, true).rotateX(Math.PI / 2), carbonMat);
    tailOuter.position.set(0, 0.06, -2.14);
    model.add(tailOuter);

    const tailRing = new THREE.Mesh(new THREE.TorusGeometry(0.58, 0.072, 10, 26), bodyMat);
    tailRing.position.set(0, 0.06, -2.38);
    model.add(tailRing);

    const tailSpinner = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 12).rotateX(-Math.PI / 2), titaniumMat);
    tailSpinner.position.set(0, 0.06, -2.28);
    model.add(tailSpinner);

    const tailDisc = new THREE.Mesh(
      new THREE.CircleGeometry(0.52, 22),
      new THREE.MeshBasicMaterial({ color: 0xFEF08A, transparent: true, opacity: 0.34, side: THREE.DoubleSide, depthWrite: false })
    );
    tailDisc.position.set(0, 0.06, -2.22);
    model.add(tailDisc);

    // 气动件 3D 升级联动套件（汇天风洞导流罩 / AF1 冠军双层尾翼）
    const aeroXpengGroup = new THREE.Group();
    const aeroOrangeMat = new THREE.MeshStandardMaterial({ color: 0xEA580C, metalness: 0.35, roughness: 0.24 });
    [-1, 1].forEach(side => {
      const canard = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.04, 0.26), aeroOrangeMat);
      canard.position.set(side * 0.56, 0.06, 1.85);
      canard.rotation.z = side * 0.22;
      aeroXpengGroup.add(canard);
      const podWing = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.72), aeroOrangeMat);
      podWing.position.set(side * 0.96, 0.16, -0.32);
      aeroXpengGroup.add(podWing);
    });
    aeroXpengGroup.visible = false;
    model.add(aeroXpengGroup);

    const aeroApexGroup = new THREE.Group();
    const apexGoldMat = new THREE.MeshStandardMaterial({ color: 0xFACC15, emissive: 0xCA8A04, emissiveIntensity: 0.28, metalness: 0.6, roughness: 0.18 });
    const topDrsWing = new THREE.Mesh(new THREE.BoxGeometry(2.08, 0.045, 0.24), darkCarbonMat);
    topDrsWing.position.set(0, 1.09, -2.14);
    topDrsWing.rotation.x = 0.24;
    aeroApexGroup.add(topDrsWing);
    [-1.04, 1.04].forEach(ax => {
      const goldTrim = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.62, 0.58), apexGoldMat);
      goldTrim.position.set(ax, 0.86, -2.06);
      aeroApexGroup.add(goldTrim);
    });
    aeroApexGroup.visible = false;
    model.add(aeroApexGroup);

    // 动力件 3D 升级联动套件（A级竞赛红环喷口 / S级厂队超导金环矢量喷口）
    const powerRaceGroup = new THREE.Group();
    const raceLipMat = new THREE.MeshStandardMaterial({ color: 0xEF4444, emissive: 0x991B1B, emissiveIntensity: 0.45, metalness: 0.55, roughness: 0.2 });
    const raceOuterRing = new THREE.Mesh(new THREE.TorusGeometry(0.65, 0.055, 10, 26), raceLipMat);
    raceOuterRing.position.set(0, 0.06, -2.44);
    powerRaceGroup.add(raceOuterRing);
    powerRaceGroup.visible = false;
    model.add(powerRaceGroup);

    const powerFactGroup = new THREE.Group();
    const factGoldMat = new THREE.MeshStandardMaterial({ color: 0xFACC15, emissive: 0xEAB308, emissiveIntensity: 0.48, metalness: 0.8, roughness: 0.15 });
    const factRing1 = new THREE.Mesh(new THREE.TorusGeometry(0.66, 0.065, 10, 28), factGoldMat);
    factRing1.position.set(0, 0.06, -2.44);
    powerFactGroup.add(factRing1);
    const factRing2 = new THREE.Mesh(new THREE.TorusGeometry(0.50, 0.045, 10, 24), new THREE.MeshBasicMaterial({ color: 0x38BDF8 }));
    factRing2.position.set(0, 0.06, -2.56);
    powerFactGroup.add(factRing2);
    powerFactGroup.visible = false;
    model.add(powerFactGroup);

    const plumeCone = new THREE.Mesh(
      new THREE.ConeGeometry(0.42, 2.35, 12).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: cfg.isPlayer ? 0xFACC15 : 0x38BDF8, transparent: true, opacity: 0.64 })
    );
    plumeCone.position.set(0, 0.06, -3.55);
    model.add(plumeCone);

    let beaconRing = null;
    if (cfg.isPlayer && !isShowcase) {
      beaconRing = new THREE.Mesh(
        new THREE.RingGeometry(2.75, 3.15, 36).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xFACC15, side: THREE.DoubleSide, transparent: true, opacity: 0.85 })
      );
      beaconRing.position.y = -0.35;
      root.add(beaconRing);
      model.scale.setScalar(1.16);
    } else if (!isShowcase) {
      model.scale.setScalar(0.92);
    }

    // 10) 3D 空气动力学气流可视化（低压尾流青色流线 + 下洗乱流警示涡环）
    let slipstreamGroup = null;
    let downwashGroup = null;
    if (!isShowcase) {
      slipstreamGroup = new THREE.Group();
      const slipMat = new THREE.MeshBasicMaterial({ color: 0x06B6D4, transparent: true, opacity: 0.72 });
      [[-1.35, 0.22], [1.35, 0.22], [-0.82, 0.58], [0.82, 0.58]].forEach(([sx, sy]) => {
        const ribbon = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.065, 3.8), slipMat);
        ribbon.position.set(sx, sy, 0.4);
        slipstreamGroup.add(ribbon);
      });
      slipstreamGroup.visible = false;
      model.add(slipstreamGroup);

      downwashGroup = new THREE.Group();
      const washMat = new THREE.MeshBasicMaterial({ color: 0xEF4444, transparent: true, opacity: 0.68, side: THREE.DoubleSide });
      [-1.35, 1.35].forEach(wx => {
        const vortex = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.055, 6, 18).rotateX(Math.PI / 2), washMat);
        vortex.position.set(wx, 0.48, 1.15);
        downwashGroup.add(vortex);
      });
      downwashGroup.visible = false;
      model.add(downwashGroup);
    }

    return { root, model, bodyMat, accentMat, vfxMat, leftBrake, rightBrake, plumeCone, beaconRing, slipstreamGroup, downwashGroup, aeroXpengGroup, aeroApexGroup, powerRaceGroup, powerFactGroup };
  }

  /**
   * 挂载轻量级 3D 赛机展台到主站 Hero 预留位 (#af1HeroAircraftShowcaseSlot)
   * 返回控制句柄：{ pause(), resume(), resize(), dispose() }
   */
  const HERO_FUSELAGE_PALETTE = {
    f_std:   { bodyHex: 0xFACC15, accentHex: 0xDC2626 },
    f_sky:   { bodyHex: 0x0EA5E9, accentHex: 0xFACC15 },
    f_dji:   { bodyHex: 0x1E293B, accentHex: 0xF59E0B },
    f_xpeng: { bodyHex: 0xEA580C, accentHex: 0xF8FAFC }
  };
  const HERO_ROTOR_VFX = {
    r_std:    0x64748B,
    r_gold:   0xEAB308,
    r_dji:    0x0EA5E9,
    r_plasma: 0x9333EA
  };

  function resolvePlayerCraftVisual(overrideVisual) {
    if (overrideVisual && typeof overrideVisual === 'object' && overrideVisual.bodyHex) {
      return {
        bodyHex: overrideVisual.bodyHex,
        accentHex: overrideVisual.accentHex || 0xDC2626,
        vfxHex: overrideVisual.vfxHex || 0xEAB308,
        aero: overrideVisual.aero || 'a_std',
        power: overrideVisual.power || 'p_race'
      };
    }
    if (global.AF1Game && typeof global.AF1Game.getPlayerCraftVisual === 'function') {
      const live = global.AF1Game.getPlayerCraftVisual();
      if (live && live.bodyHex) return live;
    }
    let eq = { body: 'body2', rotor: 'rotor3', drive: 'drive2', battery: 'battery2', aero: 'aero2', thrust: 'thrust3' };
    try {
      let raw = null;
      const keys = ['af1_game_save_v1', 'af1_game_state_v3', 'af1_game_state_v2'];
      for (let i = 0; i < keys.length; i++) {
        const v = global.localStorage && global.localStorage.getItem(keys[i]);
        if (v) { raw = v; break; }
      }
      if (!raw && typeof global.name === 'string' && global.name.indexOf('AF1_GAME_SAVE_V1:') === 0) {
        raw = global.name.slice('AF1_GAME_SAVE_V1:'.length);
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.craftLoadout && parsed.craftLoadout.equipped) {
          eq = Object.assign(eq, parsed.craftLoadout.equipped);
        }
      }
    } catch (e) {}
    const bodyKey = eq.body || eq.fuselage || 'body2';
    const fPal = HERO_FUSELAGE_PALETTE[bodyKey] || { bodyHex: 0x1E1B4B, accentHex: 0xA3E635 };
    return {
      bodyHex: fPal.bodyHex,
      accentHex: fPal.accentHex,
      vfxHex: HERO_ROTOR_VFX[eq.rotor || eq.rotors] || 0xA3E635,
      aero: eq.aero || 'aero2',
      thrust: eq.thrust || eq.power || 'thrust3'
    };
  }

  function applyVisualToRig(rig, visual) {
    if (!rig || !visual) return;
    if (rig.plumeCone) rig.plumeCone.visible = false;
    if (rig.bodyMat && rig.bodyMat.color) rig.bodyMat.color.setHex(visual.bodyHex || 0xFACC15);
    if (rig.accentMat && rig.accentMat.color) rig.accentMat.color.setHex(visual.accentHex || 0xDC2626);
    if (rig.vfxMat && rig.vfxMat.color) rig.vfxMat.color.setHex(visual.vfxHex || 0xEAB308);
    if (rig.aeroXpengGroup) rig.aeroXpengGroup.visible = (visual.aero === 'a_xpeng');
    if (rig.aeroApexGroup)  rig.aeroApexGroup.visible  = (visual.aero === 'a_apex');
    if (rig.powerRaceGroup) rig.powerRaceGroup.visible = (visual.power === 'p_race');
    if (rig.powerFactGroup) rig.powerFactGroup.visible = (visual.power === 'p_fact');
  }

  function renderHeroStaticFallback(container) {
    container.innerHTML = `
      <div class="w-full h-full flex flex-col items-center justify-center gap-2 px-3 py-2 text-center select-none" style="background:radial-gradient(circle at 50% 60%, rgba(254,240,138,0.28), transparent 70%);">
        <svg viewBox="0 0 220 96" class="w-40 h-16" aria-label="AF1 竞速飞行器静态展台" role="img">
          <ellipse cx="110" cy="80" rx="76" ry="10" fill="none" stroke="#EAB308" stroke-width="2.5" stroke-dasharray="6 4" opacity="0.75"/>
          <path d="M46 46 L94 34 L126 34 L174 46 L158 55 L126 50 L94 50 L62 55 Z" fill="#FACC15" stroke="#1D1D1F" stroke-width="2.5" stroke-linejoin="round"/>
          <path d="M96 34 L110 20 L124 34 Z" fill="#1D1D1F"/>
          <circle cx="52" cy="46" r="10" fill="none" stroke="#1D1D1F" stroke-width="2.5"/>
          <circle cx="168" cy="46" r="10" fill="none" stroke="#1D1D1F" stroke-width="2.5"/>
          <rect x="98" y="40" width="24" height="6" rx="3" fill="#DC2626"/>
        </svg>
        <div style="font-size:11px;font-weight:700;color:#424245;background:rgba(255,255,255,0.88);border:1px solid rgba(15,23,42,0.08);border-radius:999px;padding:3px 10px;">
          AF1 竞速机展台 · 静态预览模式
        </div>
      </div>
    `;
    container.style.cursor = 'default';
    return {
      isFallback: true,
      pause() {},
      resume() {},
      syncFromGame() {},
      resize() {},
      dispose() {}
    };
  }

  function detectWebGL() {
    try {
      const c = document.createElement('canvas');
      const gl = c && (c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl'));
      if (!gl) return false;
      try {
        const ext = gl.getExtension('WEBGL_lose_context');
        if (ext && typeof ext.loseContext === 'function') ext.loseContext();
      } catch (e) {}
      return true;
    } catch (e) {
      return false;
    }
  }

  function mountHeroShowcase(containerOrId, options) {
    const container = typeof containerOrId === 'string'
      ? document.getElementById(containerOrId)
      : containerOrId;
    if (!container) return null;

    if (typeof global.THREE === 'undefined' || !detectWebGL()) {
      console.warn('[AF1Craft3D] Three.js 或 WebGL 不可用，已切换首页静态展台兜底。');
      return renderHeroStaticFallback(container);
    }

    const opts = Object.assign({
      hex: 0xFACC15,
      accentHex: 0xDC2626,
      allowDragRotate: true,
      autoIdleBob: true,
      initialYaw: 0.62
    }, options || {});

    // 清空占位提示文案
    container.innerHTML = '';
    container.style.position = container.style.position || 'relative';
    container.style.cursor = opts.allowDragRotate ? 'grab' : 'default';

    const scene = new THREE.Scene();
    const w = Math.max(120, container.clientWidth || 320);
    const h = Math.max(120, container.clientHeight || 190);
    const camera = new THREE.PerspectiveCamera(32, w / h, 0.1, 100);
    camera.position.set(0, 2.35, 8.2);
    camera.lookAt(0, 0.08, 0);

    let renderer = null;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch (err) {
      console.warn('[AF1Craft3D] Hero WebGLRenderer 创建失败，已降级为静态展台：', err);
      return renderHeroStaticFallback(container);
    }
    renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, 2));
    renderer.setSize(w, h);
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.appendChild(renderer.domElement);

    scene.add(new THREE.AmbientLight(0xFFFFFF, 0.92));
    const keyLight = new THREE.DirectionalLight(0xFFFBEB, 1.15);
    keyLight.position.set(6, 10, 8);
    scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(0xFDE047, 0.55);
    rimLight.position.set(-7, 4, -6);
    scene.add(rimLight);

    const initialVisual = resolvePlayerCraftVisual();
    const rig = buildConfig2Craft3D({ hex: initialVisual.bodyHex, accentHex: initialVisual.accentHex, isPlayer: true }, true);
    applyVisualToRig(rig, initialVisual);
    rig.root.scale.setScalar(1.06);
    rig.root.rotation.y = opts.initialYaw;
    scene.add(rig.root);

    // 底部简洁亮黄单环呼应游戏展台风格
    const ringGeo = new THREE.RingGeometry(2.55, 2.72, 64);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xFACC15, transparent: true, opacity: 0.72, side: THREE.DoubleSide });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.y = -0.62;
    scene.add(ringMesh);

    let yaw = opts.initialYaw;
    let dragging = false;
    let lastX = 0;
    let rafId = null;
    let active = true;
    let disposed = false;

    const onDown = (e) => {
      if (!opts.allowDragRotate) return;
      dragging = true;
      lastX = e.clientX != null ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
      container.style.cursor = 'grabbing';
    };
    const onMove = (e) => {
      if (!dragging) return;
      const cx = e.clientX != null ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : lastX);
      yaw += (cx - lastX) * 0.011;
      lastX = cx;
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      container.style.cursor = opts.allowDragRotate ? 'grab' : 'default';
    };

    const syncFromGame = (overrideVisual) => {
      if (disposed) return;
      applyVisualToRig(rig, resolvePlayerCraftVisual(overrideVisual));
      if (!active) renderer.render(scene, camera);
    };
    const onCraftUpdated = (e) => syncFromGame(e && e.detail ? e.detail : null);
    const onStorageSync = (e) => {
      if (!e || e.key === 'af1_game_save_v1') syncFromGame();
    };

    renderer.domElement.addEventListener('pointerdown', onDown);
    global.addEventListener('pointermove', onMove);
    global.addEventListener('pointerup', onUp);
    global.addEventListener('af1-game:craft-updated', onCraftUpdated);
    global.addEventListener('storage', onStorageSync);

    const resize = () => {
      if (disposed) return;
      const nw = container.clientWidth;
      const nh = container.clientHeight;
      if (nw < 10 || nh < 10) return;
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
    };

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(resize);
      ro.observe(container);
    } else {
      global.addEventListener('resize', resize);
    }

    const tick = (now) => {
      if (!active || disposed) return;
      rafId = requestAnimationFrame(tick);
      rig.root.rotation.y = yaw;
      if (opts.autoIdleBob) {
        rig.root.position.y = Math.sin(now * 0.0022) * 0.07;
      }
      if (Array.isArray(rig.rotors)) {
        for (let i = 0; i < rig.rotors.length; i++) {
          rig.rotors[i].rotation.y += 0.28 * (i % 2 === 0 ? 1 : -1);
        }
      }
      renderer.render(scene, camera);
    };

    rafId = requestAnimationFrame(tick);

    return {
      pause() {
        active = false;
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
      },
      resume() {
        if (disposed) return;
        syncFromGame();
        if (active) return;
        active = true;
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
        global.removeEventListener('af1-game:craft-updated', onCraftUpdated);
        global.removeEventListener('storage', onStorageSync);
        if (ro) ro.disconnect();
        else global.removeEventListener('resize', resize);
        renderer.dispose();
        if (renderer.domElement.parentNode === container) {
          container.removeChild(renderer.domElement);
        }
      }
    };
  }

  global.AF1Craft3D = {
    buildConfig2Craft3D,
    mountHeroShowcase,
    resolvePlayerCraftVisual,
    applyVisualToRig
  };
})(window);
