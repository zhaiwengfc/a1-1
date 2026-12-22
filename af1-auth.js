/**
 * AF1 账户与云端存档同步模块 (af1-auth.js)
 * 支持：
 *   1. 邮箱云端登录（Supabase Auth + PostgREST）：密码登录 / 新用户注册 / 邮箱免密链接或验证码，8 项浏览与 AF1 游戏存档跨设备实时同步
 *   2. 手机号本地账户模式：无需短信通道即可离线隔离存档，支持 JSON 一键导出/导入备份
 */
(function () {
  'use strict';

  // Supabase 云端公开配置（Publishable Key 专为浏览器前端设计，受数据库 RLS 行级安全策略保护）
  window.AF1_AUTH_CONFIG = Object.assign({
    mode: 'supabase',
    supabaseUrl: 'https://zgozeelpzkmirhmutmrp.supabase.co',
    supabasePublishableKey: 'sb_publishable_0vqDKkmbCHc3A5GsQR7BPQ_rClCrHse',
    siteUrl: 'https://zhaiwengfc.github.io/a1-1/'
  }, window.AF1_AUTH_CONFIG || {});

  const CFG = window.AF1_AUTH_CONFIG;
  const CLOUD_ENABLED = Boolean(
    CFG.mode === 'supabase' && CFG.supabaseUrl && CFG.supabasePublishableKey
  );

  const CLOUD_SESSION_KEY = 'af1_cloud_session_v1';
  const CLOUD_PROFILE_KEY = 'af1_cloud_profile_v1';
  const LOCAL_USERS_KEY = 'af1_auth_users_v1';
  const LOCAL_SESSION_KEY = 'af1_auth_session_v1';
  const GUEST_BACKUP_KEY = 'af1_auth_guest_backup_v1';
  const GAME_WIN_NAME_PREFIX = 'AF1_GAME_SAVE_V1:';

  // 全站 8 项核心用户数据键（随账号自动云端/本地同步）
  const SYNC_DATA_KEYS = [
    'a1_portal_bookmarks',
    'af1_mall_compare_ids',
    'af1_mall_pkg_map_v1',
    'af1_read_notifications_v1',
    'af1_reading_dock_v1',
    'af1_subscribed_events_v1',
    'af1_global_search_history_v1',
    'af1_game_save_v1'
  ];

  const UI_STATE = {
    tab: CLOUD_ENABLED ? 'email' : 'phone', // 'email' | 'phone'
    emailMode: 'signin', // 'signin' | 'signup' | 'otp'
    phoneMode: 'code', // 'code' | 'password'
    demoCode: '',
    demoTarget: '',
    demoExpireAt: 0,
    countdown: 0,
    countdownTimer: null,
    syncTimer: null,
    lastPushedSig: '',
    isSyncing: false
  };

  function safeParse(str, fallback) {
    if (!str) return fallback;
    try { return JSON.parse(str); } catch (e) { return fallback; }
  }

  function isValidEmail(raw) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(raw || '').trim());
  }

  function isValidPhone(raw) {
    const clean = String(raw || '').replace(/[\s\-]/g, '');
    return /^1[3-9]\d{9}$/.test(clean) || /^\+\d{8,15}$/.test(clean);
  }

  function normalizePhone(raw) {
    return String(raw || '').trim().replace(/[\s\-]/g, '');
  }

  function normalizeEmail(raw) {
    return String(raw || '').trim().toLowerCase();
  }

  function maskAccount(type, normalized) {
    if (type === 'phone') {
      if (normalized.length >= 11) {
        return normalized.slice(0, 3) + '****' + normalized.slice(-4);
      }
      return normalized.slice(0, 2) + '****' + normalized.slice(-2);
    }
    const parts = String(normalized || '').split('@');
    if (parts.length !== 2) return normalized;
    const name = parts[0];
    const shown = name.length <= 2 ? name.charAt(0) + '*' : name.slice(0, 2) + '***';
    return shown + '@' + parts[1];
  }

  function formatTime(iso) {
    if (!iso) return '刚刚';
    try {
      const dt = new Date(iso);
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${d} ${hh}:${mm}`;
    } catch (e) {
      return iso;
    }
  }

  function playClickSound() {
    if (typeof window.playSfx === 'function') {
      try { window.playSfx('click'); } catch (e) {}
    }
  }

  function showToast(msg) {
    if (typeof window.showAppToast === 'function') {
      try { window.showAppToast(msg); return; } catch (e) {}
    }
    const existing = document.getElementById('af1AuthToast');
    if (existing) existing.remove();
    const el = document.createElement('div');
    el.id = 'af1AuthToast';
    el.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 z-[120] px-4 py-2.5 rounded-full bg-[#1D1D1F] text-white text-xs sm:text-sm font-semibold shadow-lg pointer-events-none transition-opacity';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 260);
    }, 2400);
  }

  function showInlineMessage(scope, msg, tone) {
    const id = scope === 'account' ? 'af1AccountStatusMsg' : 'af1AuthErrorMsg';
    const el = document.getElementById(id);
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.className = 'rounded-xl px-3 py-2 text-xs font-semibold border leading-relaxed ' + (
      tone === 'success'
        ? 'bg-[#ECFDF5] text-[#065F46] border-[#A7F3D0]'
        : tone === 'info'
          ? 'bg-[#F3F4F6] text-[#1D1D1F] border-[#E5E7EB]'
          : 'bg-[#FEF2F2] text-[#991B1B] border-[#FECACA]'
    );
  }

  // ==================== 工作区数据快照与合并 ====================

  function captureCurrentWorkspaceData() {
    const snapshot = {};
    SYNC_DATA_KEYS.forEach(k => {
      const val = localStorage.getItem(k);
      if (val !== null) snapshot[k] = val;
    });
    return snapshot;
  }

  function applyWorkspaceData(data) {
    const payload = data && typeof data === 'object' ? data : {};
    SYNC_DATA_KEYS.forEach(k => {
      if (typeof payload[k] === 'string') {
        localStorage.setItem(k, payload[k]);
      } else {
        localStorage.removeItem(k);
      }
    });
    try {
      if (typeof payload.af1_game_save_v1 === 'string' && payload.af1_game_save_v1) {
        if (typeof window.name === 'string' && (window.name === '' || window.name.startsWith(GAME_WIN_NAME_PREFIX))) {
          window.name = GAME_WIN_NAME_PREFIX + payload.af1_game_save_v1;
        }
      } else if (typeof window.name === 'string' && window.name.startsWith(GAME_WIN_NAME_PREFIX)) {
        window.name = '';
      }
    } catch (e) {}
  }

  function hasAnyData(data) {
    if (!data || typeof data !== 'object') return false;
    return SYNC_DATA_KEYS.some(k => {
      const raw = data[k];
      if (!raw) return false;
      const parsed = safeParse(raw, null);
      if (Array.isArray(parsed)) return parsed.length > 0;
      if (parsed && typeof parsed === 'object') return Object.keys(parsed).length > 0;
      return true;
    });
  }

  function mergeWorkspaceData(primaryData, secondaryData) {
    const merged = Object.assign({}, primaryData || {});
    const extra = secondaryData || {};

    ['a1_portal_bookmarks', 'af1_mall_compare_ids', 'af1_subscribed_events_v1', 'af1_read_notifications_v1', 'af1_global_search_history_v1'].forEach(k => {
      const a = safeParse(merged[k], []);
      const b = safeParse(extra[k], []);
      if (Array.isArray(a) || Array.isArray(b)) {
        const listA = Array.isArray(a) ? a : [];
        const listB = Array.isArray(b) ? b : [];
        const seen = new Set();
        const out = [];
        listA.concat(listB).forEach(item => {
          const sig = typeof item === 'object' ? JSON.stringify(item) : String(item);
          if (!seen.has(sig)) {
            seen.add(sig);
            out.push(item);
          }
        });
        merged[k] = JSON.stringify(out);
      }
    });

    ['af1_mall_pkg_map_v1', 'af1_reading_dock_v1'].forEach(k => {
      const a = safeParse(merged[k], null);
      const b = safeParse(extra[k], null);
      if (a && typeof a === 'object' && !Array.isArray(a) && b && typeof b === 'object' && !Array.isArray(b)) {
        merged[k] = JSON.stringify(Object.assign({}, b, a));
      } else if (!merged[k] && extra[k]) {
        merged[k] = extra[k];
      }
    });

    if (!merged.af1_game_save_v1 && extra.af1_game_save_v1) {
      merged.af1_game_save_v1 = extra.af1_game_save_v1;
    }

    return merged;
  }

  function computeDataStats(data) {
    const d = data && typeof data === 'object' ? data : {};
    const bookmarks = safeParse(d.a1_portal_bookmarks, []);
    const events = safeParse(d.af1_subscribed_events_v1, []);
    const compares = safeParse(d.af1_mall_compare_ids, []);
    const game = safeParse(d.af1_game_save_v1, null);

    let gameText = '暂无存档';
    if (game && typeof game === 'object') {
      const pts = game.playerPoints != null ? game.playerPoints
        : (game.points != null ? game.points
          : (game.seasonPoints != null ? game.seasonPoints : null));
      const raceIdx = game.roundIndex != null ? (Number(game.roundIndex) + 1)
        : (game.currentRound != null ? game.currentRound : null);
      if (pts != null) {
        gameText = '积分 ' + pts;
      } else if (raceIdx != null) {
        gameText = '第 ' + raceIdx + ' 站';
      } else {
        gameText = '已存档';
      }
    }

    return {
      bookmarksCount: Array.isArray(bookmarks) ? bookmarks.length : 0,
      eventsCount: Array.isArray(events) ? events.length : 0,
      comparesCount: Array.isArray(compares) ? compares.length : 0,
      gameText
    };
  }

  // ==================== Supabase 云端 API 封装 ====================

  function getCloudSession() {
    const s = safeParse(localStorage.getItem(CLOUD_SESSION_KEY), null);
    return s && s.access_token && s.user && s.user.id ? s : null;
  }

  function saveCloudSession(session) {
    if (!session) {
      localStorage.removeItem(CLOUD_SESSION_KEY);
      localStorage.removeItem(CLOUD_PROFILE_KEY);
      return;
    }
    const expiresIn = Number(session.expires_in || 3600);
    const expiresAt = session.expires_at
      ? (session.expires_at > 1e12 ? session.expires_at : session.expires_at * 1000)
      : (Date.now() + expiresIn * 1000);
    localStorage.setItem(CLOUD_SESSION_KEY, JSON.stringify({
      access_token: session.access_token,
      refresh_token: session.refresh_token || '',
      expires_at: expiresAt,
      user: session.user
    }));
  }

  function getCloudProfileCache() {
    return safeParse(localStorage.getItem(CLOUD_PROFILE_KEY), null);
  }

  function saveCloudProfileCache(profile) {
    if (!profile) {
      localStorage.removeItem(CLOUD_PROFILE_KEY);
      return;
    }
    localStorage.setItem(CLOUD_PROFILE_KEY, JSON.stringify(profile));
  }

  function translateSupabaseError(rawMsg) {
    const m = String(rawMsg || '').toLowerCase();
    if (m.includes('invalid login credentials')) return '邮箱或密码不正确，若尚未注册请切换到「注册账号」';
    if (m.includes('email not confirmed')) return '该邮箱尚未验证，请先到邮箱点击确认链接后再登录';
    if (m.includes('user already registered')) return '该邮箱已注册，请切换到「密码登录」直接登录';
    if (m.includes('password should be at least')) return '密码长度至少需要 6 位';
    if (m.includes('rate limit') || m.includes('too many requests')) return '发送过于频繁，请稍等 1 分钟后再试';
    if (m.includes('token has expired') || m.includes('otp_expired') || m.includes('invalid token')) return '验证码无效或已过期，请重新获取';
    if (m.includes('failed to fetch') || m.includes('networkerror')) return '网络连接云端服务失败，请检查网络后重试';
    return rawMsg || '操作失败，请稍后重试';
  }

  async function sbAuthFetch(path, options) {
    const opts = options || {};
    const headers = Object.assign({
      apikey: CFG.supabasePublishableKey,
      'Content-Type': 'application/json'
    }, opts.headers || {});
    const res = await fetch(CFG.supabaseUrl + path, Object.assign({}, opts, { headers }));
    const text = await res.text();
    const json = safeParse(text, {});
    if (!res.ok) {
      const errMsg = json.error_description || json.msg || json.message || json.error || `HTTP ${res.status}`;
      throw new Error(translateSupabaseError(errMsg));
    }
    return json;
  }

  async function ensureValidCloudToken() {
    const s = getCloudSession();
    if (!s) return null;
    if (Date.now() < (s.expires_at - 60000)) {
      return s;
    }
    if (!s.refresh_token) return s;
    try {
      const refreshed = await sbAuthFetch('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        body: JSON.stringify({ refresh_token: s.refresh_token })
      });
      if (refreshed && refreshed.access_token) {
        saveCloudSession(refreshed);
        return getCloudSession();
      }
    } catch (e) {
      // 刷新失败且已彻底过期则清理会话
      if (Date.now() > s.expires_at) {
        saveCloudSession(null);
        renderHeaderButton();
        return null;
      }
    }
    return s;
  }

  async function sbFetchRemoteProfile(session) {
    const s = session || await ensureValidCloudToken();
    if (!s) return null;
    const url = `${CFG.supabaseUrl}/rest/v1/af1_user_profiles?user_id=eq.${encodeURIComponent(s.user.id)}&select=user_id,email,nickname,workspace_data,updated_at`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: CFG.supabasePublishableKey,
        Authorization: 'Bearer ' + s.access_token,
        Accept: 'application/json'
      }
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error('读取云端存档失败：' + t);
    }
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  async function sbUpsertRemoteProfile(session, nickname, workspaceData, keepalive) {
    const s = session || await ensureValidCloudToken();
    if (!s) return null;
    const nowIso = new Date().toISOString();
    const payload = {
      user_id: s.user.id,
      email: s.user.email || '',
      nickname: nickname != null ? nickname : ((getCloudProfileCache() || {}).nickname || ''),
      workspace_data: workspaceData || captureCurrentWorkspaceData(),
      updated_at: nowIso
    };
    const url = `${CFG.supabaseUrl}/rest/v1/af1_user_profiles?on_conflict=user_id`;
    const res = await fetch(url, {
      method: 'POST',
      keepalive: Boolean(keepalive),
      headers: {
        apikey: CFG.supabasePublishableKey,
        Authorization: 'Bearer ' + s.access_token,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error('保存云端存档失败：' + t);
    }
    const rows = safeParse(await res.text(), []);
    const saved = (Array.isArray(rows) && rows[0]) ? rows[0] : payload;
    saveCloudProfileCache(saved);
    UI_STATE.lastPushedSig = JSON.stringify(saved.workspace_data || {});
    return saved;
  }

  async function finalizeCloudLogin(sessionData, mergeGuest) {
    const guestSnapshot = captureCurrentWorkspaceData();
    if (!getCloudSession() && !getLocalSession() && hasAnyData(guestSnapshot)) {
      try { localStorage.setItem(GUEST_BACKUP_KEY, JSON.stringify(guestSnapshot)); } catch (e) {}
    }

    // 切入云端账号前清理本地账号会话标记，避免双会话冲突
    localStorage.removeItem(LOCAL_SESSION_KEY);
    saveCloudSession(sessionData);
    const activeSession = getCloudSession();

    let remote = null;
    try {
      remote = await sbFetchRemoteProfile(activeSession);
    } catch (e) {
      // 表未建或网络短暂抖动时降级写入
    }

    const remoteData = (remote && remote.workspace_data && typeof remote.workspace_data === 'object')
      ? remote.workspace_data
      : {};
    const finalData = mergeGuest ? mergeWorkspaceData(remoteData, guestSnapshot) : remoteData;
    const nickname = (remote && remote.nickname) || '';

    applyWorkspaceData(finalData);
    try {
      await sbUpsertRemoteProfile(activeSession, nickname, finalData, false);
    } catch (e) {
      saveCloudProfileCache({
        user_id: activeSession.user.id,
        email: activeSession.user.email || '',
        nickname,
        workspace_data: finalData,
        updated_at: new Date().toISOString()
      });
    }

    renderHeaderButton();
    closeAuthModal();
    showToast(`已登录云端账户，正在载入你的跨设备存档...`);
    setTimeout(() => location.reload(), 450);
  }

  // 自动捕获邮箱确认/免密链接跳转回来的 #access_token=...
  async function handleAuthCallbackHashIfPresent() {
    if (!CLOUD_ENABLED) return false;
    const rawHash = window.location.hash || '';
    if (rawHash.includes('error_code=') || rawHash.includes('error=')) {
      const errParams = new URLSearchParams(rawHash.replace(/^#/, ''));
      const errCode = errParams.get('error_code') || errParams.get('error') || '';
      const errDesc = errParams.get('error_description') || '';
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (e) {}
      openAuthModal();
      showInlineMessage('auth', translateSupabaseError(errCode + ' ' + errDesc) + '（如使用 Outlook 等邮箱，链接可能被安全扫描提前消费，可重新发送或配置自定义 SMTP 改用 6 位验证码）', 'error');
      return false;
    }
    if (!rawHash.includes('access_token=')) return false;
    const params = new URLSearchParams(rawHash.replace(/^#/, ''));
    const accessToken = params.get('access_token');
    const refreshToken = params.get('refresh_token') || '';
    const expiresIn = Number(params.get('expires_in') || 3600);
    if (!accessToken) return false;

    // 立即清理地址栏敏感 token，避免干扰页面路由
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (e) {}

    try {
      const userObj = await sbAuthFetch('/auth/v1/user', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      if (userObj && userObj.id) {
        await finalizeCloudLogin({
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: expiresIn,
          user: userObj
        }, true);
        return true;
      }
    } catch (e) {
      showToast('邮箱验证回调解析失败，请重新登录');
    }
    return false;
  }

  async function syncCloudNow(silent, forcePullCheck) {
    if (!CLOUD_ENABLED || UI_STATE.isSyncing) return false;
    const s = await ensureValidCloudToken();
    if (!s) return false;

    const currentData = captureCurrentWorkspaceData();
    const currentSig = JSON.stringify(currentData);

    // 自动后台轮询时，如果数据没变且不要求强制检查远端，直接跳过省流量
    if (silent && !forcePullCheck && UI_STATE.lastPushedSig && UI_STATE.lastPushedSig === currentSig) {
      return true;
    }

    UI_STATE.isSyncing = true;
    try {
      const cached = getCloudProfileCache();
      if (forcePullCheck) {
        const remote = await sbFetchRemoteProfile(s);
        if (remote && remote.updated_at) {
          const remoteTs = Date.parse(remote.updated_at) || 0;
          const localTs = cached && cached.updated_at ? (Date.parse(cached.updated_at) || 0) : 0;
          if (remoteTs > localTs + 2000 && remote.workspace_data && hasAnyData(remote.workspace_data)) {
            const merged = mergeWorkspaceData(remote.workspace_data, currentData);
            const changed = JSON.stringify(merged) !== currentSig;
            saveCloudProfileCache(remote);
            if (changed) {
              applyWorkspaceData(merged);
              UI_STATE.lastPushedSig = JSON.stringify(merged);
              showToast('检测到你在其他设备更新了云端存档，已自动同步');
              if (!silent) {
                renderAccountStats(getCurrentUser());
                showInlineMessage('account', '已从云端拉取最新跨设备存档（刷新页面可立即查看更新）', 'success');
              }
              return true;
            }
          }
        }
      }

      const saved = await sbUpsertRemoteProfile(s, (cached && cached.nickname) || '', currentData, false);
      if (!silent) {
        renderAccountStats(getCurrentUser());
        showInlineMessage('account', '已成功同步全部收藏、订阅与 AF1 游戏存档至云端', 'success');
      }
      return Boolean(saved);
    } catch (e) {
      if (!silent) {
        showInlineMessage('account', e.message || '云端同步失败，请稍后重试', 'error');
      }
      return false;
    } finally {
      UI_STATE.isSyncing = false;
    }
  }

  // ==================== 本地手机号账户（兜底模式） ====================

  function loadLocalUsers() {
    const obj = safeParse(localStorage.getItem(LOCAL_USERS_KEY), {});
    return obj && typeof obj === 'object' ? obj : {};
  }

  function saveLocalUsers(users) {
    try {
      localStorage.setItem(LOCAL_USERS_KEY, JSON.stringify(users));
      return true;
    } catch (e) {
      return false;
    }
  }

  function getLocalSession() {
    const s = safeParse(localStorage.getItem(LOCAL_SESSION_KEY), null);
    if (!s || !s.userId) return null;
    const users = loadLocalUsers();
    return users[s.userId] ? s : null;
  }

  async function hashPassword(plain, salt) {
    const input = 'af1_salt_' + salt + '::' + String(plain || '');
    if (window.crypto && window.crypto.subtle && window.TextEncoder) {
      try {
        const buf = new TextEncoder().encode(input);
        const digest = await window.crypto.subtle.digest('SHA-256', buf);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      } catch (e) {}
    }
    let h1 = 0xdeadbeef ^ input.length;
    let h2 = 0x41c6ce57 ^ input.length;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function syncLocalSnapshot(silent) {
    const s = getLocalSession();
    if (!s) return false;
    const users = loadLocalUsers();
    const user = users[s.userId];
    if (!user) return false;
    user.data = captureCurrentWorkspaceData();
    user.lastSyncedAt = new Date().toISOString();
    users[s.userId] = user;
    const ok = saveLocalUsers(users);
    if (ok && !silent) {
      showInlineMessage('account', '已保存当前浏览与游戏存档到本地账户', 'success');
      renderAccountStats(getCurrentUser());
    }
    return ok;
  }

  // ==================== 统一当前用户视图 ====================

  function getCurrentUser() {
    const cs = getCloudSession();
    if (cs) {
      const profile = getCloudProfileCache() || {};
      const email = cs.user.email || profile.email || '';
      return {
        storageMode: 'cloud',
        id: cs.user.id,
        type: 'email',
        account: email,
        maskedAccount: maskAccount('email', email),
        nickname: profile.nickname || '',
        lastSyncedAt: profile.updated_at || '',
        data: captureCurrentWorkspaceData()
      };
    }
    const ls = getLocalSession();
    if (ls) {
      const users = loadLocalUsers();
      const u = users[ls.userId];
      if (u) {
        return {
          storageMode: 'local',
          id: u.id,
          type: u.type,
          account: u.account,
          maskedAccount: u.maskedAccount || maskAccount(u.type, u.account),
          nickname: u.nickname || '',
          lastSyncedAt: u.lastSyncedAt || u.lastLoginAt || '',
          data: captureCurrentWorkspaceData()
        };
      }
    }
    return null;
  }

  function shortDisplayLabel(user) {
    if (!user) return '登录';
    if (user.nickname && user.nickname.trim()) {
      const nick = user.nickname.trim();
      return nick.length > 8 ? nick.slice(0, 7) + '…' : nick;
    }
    if (user.type === 'phone') {
      return '飞手 ' + String(user.account).slice(-4);
    }
    const prefix = String(user.account).split('@')[0] || '飞手';
    return prefix.length > 8 ? prefix.slice(0, 7) + '…' : prefix;
  }

  // ==================== UI 渲染与交互 ====================

  function injectStyles() {
    if (document.getElementById('af1AuthStyles')) return;
    const style = document.createElement('style');
    style.id = 'af1AuthStyles';
    style.textContent = `
      .af1-auth-backdrop {
        background: rgba(15, 23, 42, 0.42);
        backdrop-filter: blur(6px);
      }
      .af1-auth-tab {
        transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
      }
      .af1-auth-tab.is-active {
        background: #1D1D1F;
        color: #FFFFFF;
        border-color: #1D1D1F;
      }
      .af1-auth-mode-btn.is-active {
        color: #1D1D1F;
        border-bottom: 2px solid #1D1D1F;
      }
      .af1-auth-input:focus {
        outline: none;
        border-color: #1D1D1F;
        box-shadow: 0 0 0 3px rgba(29, 29, 31, 0.08);
      }
    `;
    document.head.appendChild(style);
  }

  function buildModals() {
    if (document.getElementById('af1AuthModal')) return;
    const wrapper = document.createElement('div');
    wrapper.id = 'af1AuthLayer';
    wrapper.innerHTML = `
      <!-- 登录 / 注册弹窗 -->
      <div id="af1AuthModal" class="hidden fixed inset-0 z-[105] af1-auth-backdrop flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="af1AuthModalTitle">
        <div class="w-full max-w-[430px] bg-white rounded-[24px] border border-[#E5E7EB] shadow-[0_24px_64px_rgba(0,0,0,0.2)] overflow-hidden">
          <div class="px-6 pt-5 pb-4 border-b border-[#F3F4F6] flex items-start justify-between gap-3">
            <div>
              <h2 id="af1AuthModalTitle" class="text-lg font-extrabold text-[#1D1D1F] tracking-tight">登录 AF1 账户</h2>
              <p class="text-xs text-[#6E6E73] mt-1">保存你的资讯收藏、赛事订阅与 AF1 游戏进度</p>
            </div>
            <button id="af1AuthCloseBtn" type="button" class="w-8 h-8 rounded-full bg-[#F3F4F6] hover:bg-[#E5E7EB] text-[#424245] flex items-center justify-center text-sm font-bold transition-colors shrink-0" aria-label="关闭登录窗">✕</button>
          </div>

          <div class="px-6 py-5 space-y-4">
            <!-- 方式切换：邮箱（云端同步） / 手机号（本地存档） -->
            <div class="grid grid-cols-2 gap-2 p-1 rounded-2xl bg-[#F3F4F6] border border-[#E5E7EB]">
              <button type="button" data-auth-tab="email" class="af1-auth-tab is-active h-9 rounded-xl text-xs sm:text-sm font-bold border border-transparent text-[#424245] flex items-center justify-center gap-1.5">
                <span>邮箱登录</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#10B981]/15 text-[#059669]">云端</span>
              </button>
              <button type="button" data-auth-tab="phone" class="af1-auth-tab h-9 rounded-xl text-xs sm:text-sm font-bold border border-transparent text-[#424245] flex items-center justify-center gap-1.5">
                <span>手机号登录</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-black/[0.06] text-[#6E6E73]">本地</span>
              </button>
            </div>

            <!-- 邮箱模式子标签 -->
            <div id="af1EmailModeBar" class="flex items-center gap-5 border-b border-[#E5E7EB]">
              <button type="button" data-email-mode="signin" class="af1-auth-mode-btn is-active pb-2 text-xs font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">密码登录</button>
              <button type="button" data-email-mode="signup" class="af1-auth-mode-btn pb-2 text-xs font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">注册新账号</button>
              <button type="button" data-email-mode="otp" class="af1-auth-mode-btn pb-2 text-xs font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">邮箱免密登录</button>
            </div>

            <!-- 手机号模式子标签 -->
            <div id="af1PhoneModeBar" class="hidden flex items-center gap-5 border-b border-[#E5E7EB]">
              <button type="button" data-phone-mode="code" class="af1-auth-mode-btn is-active pb-2 text-xs font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">验证码快捷登录</button>
              <button type="button" data-phone-mode="password" class="af1-auth-mode-btn pb-2 text-xs font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">密码登录 / 注册</button>
            </div>

            <form id="af1AuthForm" class="space-y-3.5" novalidate>
              <div>
                <label id="af1AuthAccountLabel" for="af1AuthAccountInput" class="block text-xs font-bold text-[#1D1D1F] mb-1.5">邮箱地址</label>
                <input id="af1AuthAccountInput" type="email" autocomplete="username" placeholder="请输入常用邮箱，如 pilot@example.com" class="af1-auth-input w-full h-11 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F]" />
              </div>

              <!-- 密码输入 -->
              <div id="af1AuthPwdGroup">
                <label for="af1AuthPwdInput" class="block text-xs font-bold text-[#1D1D1F] mb-1.5">账户密码</label>
                <input id="af1AuthPwdInput" type="password" autocomplete="current-password" placeholder="请输入密码（至少 6 位）" class="af1-auth-input w-full h-11 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F]" />
              </div>

              <!-- 验证码输入 -->
              <div id="af1AuthCodeGroup" class="hidden">
                <label id="af1AuthCodeLabel" for="af1AuthCodeInput" class="block text-xs font-bold text-[#1D1D1F] mb-1.5">验证码</label>
                <div class="flex items-center gap-2">
                  <input id="af1AuthCodeInput" type="text" inputmode="numeric" maxlength="6" placeholder="请输入 6 位验证码" class="af1-auth-input flex-1 h-11 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F] tracking-widest" />
                  <button id="af1SendCodeBtn" type="button" class="h-11 px-3.5 rounded-xl bg-[#F3F4F6] hover:bg-[#E5E7EB] border border-[#E5E7EB] text-xs font-bold text-[#1D1D1F] whitespace-nowrap transition-colors shrink-0">发送验证邮件</button>
                </div>
                <p id="af1DemoCodeHint" class="hidden mt-1.5 px-2.5 py-1.5 rounded-lg bg-[#FEF9C3] border border-[#FDE68A] text-[11px] font-semibold text-[#1D1D1F] leading-relaxed"></p>
              </div>

              <!-- 合并访客数据 -->
              <label class="flex items-center gap-2 cursor-pointer select-none pt-0.5">
                <input id="af1MergeGuestCheckbox" type="checkbox" checked class="w-4 h-4 rounded border-[#D1D5DB] accent-[#1D1D1F]" />
                <span class="text-xs text-[#424245]">合并当前浏览器内的收藏、订阅与游戏存档</span>
              </label>

              <div id="af1AuthErrorMsg" class="hidden"></div>

              <button id="af1AuthSubmitBtn" type="submit" class="w-full h-11 rounded-xl bg-[#1D1D1F] hover:bg-[#333336] text-white text-sm font-extrabold tracking-wide transition-colors">登录云端账户</button>
            </form>

            <div id="af1AuthFooterNote" class="pt-3 border-t border-[#F3F4F6] text-[11px] leading-relaxed text-[#6E6E73]">
              <span class="font-bold text-[#059669]">云端同步已开启：</span>使用邮箱登录，你的资讯收藏、赛事订阅与 AF1 游戏进度会自动保存在云端数据库，换手机、清缓存或换电脑都不丢档。
            </div>
          </div>
        </div>
      </div>

      <!-- 个人中心弹窗 -->
      <div id="af1AccountModal" class="hidden fixed inset-0 z-[105] af1-auth-backdrop flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="af1AccountModalTitle">
        <div class="w-full max-w-[460px] bg-white rounded-[24px] border border-[#E5E7EB] shadow-[0_24px_64px_rgba(0,0,0,0.2)] overflow-hidden">
          <div class="px-6 pt-5 pb-4 border-b border-[#F3F4F6] flex items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              <div id="af1AccountAvatar" class="w-11 h-11 rounded-full bg-[#1D1D1F] text-white flex items-center justify-center text-base font-extrabold shrink-0">飞</div>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <h2 id="af1AccountModalTitle" class="text-base font-extrabold text-[#1D1D1F] truncate">飞手档案</h2>
                  <span id="af1StorageModeBadge" class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#ECFDF5] text-[#059669] border border-[#A7F3D0] whitespace-nowrap">云端同步</span>
                </div>
                <p id="af1AccountMeta" class="text-xs text-[#6E6E73] truncate mt-0.5"></p>
              </div>
            </div>
            <button id="af1AccountCloseBtn" type="button" class="w-8 h-8 rounded-full bg-[#F3F4F6] hover:bg-[#E5E7EB] text-[#424245] flex items-center justify-center text-sm font-bold transition-colors shrink-0" aria-label="关闭个人中心">✕</button>
          </div>

          <div class="px-6 py-5 space-y-4">
            <div class="flex items-center gap-2">
              <input id="af1NicknameInput" type="text" maxlength="16" placeholder="设置你的飞手昵称" class="af1-auth-input flex-1 h-10 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F]" />
              <button id="af1SaveNicknameBtn" type="button" class="h-10 px-4 rounded-xl bg-[#F3F4F6] hover:bg-[#E5E7EB] border border-[#E5E7EB] text-xs font-bold text-[#1D1D1F] whitespace-nowrap transition-colors">保存昵称</button>
            </div>

            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div class="rounded-2xl bg-[#FBFBFD] border border-[#E5E7EB] px-3 py-2.5 text-center">
                <div id="af1StatBookmarks" class="text-base font-extrabold text-[#1D1D1F]">0</div>
                <div class="text-[11px] text-[#6E6E73] mt-0.5">收藏资讯</div>
              </div>
              <div class="rounded-2xl bg-[#FBFBFD] border border-[#E5E7EB] px-3 py-2.5 text-center">
                <div id="af1StatEvents" class="text-base font-extrabold text-[#1D1D1F]">0</div>
                <div class="text-[11px] text-[#6E6E73] mt-0.5">订阅赛事</div>
              </div>
              <div class="rounded-2xl bg-[#FBFBFD] border border-[#E5E7EB] px-3 py-2.5 text-center">
                <div id="af1StatCompares" class="text-base font-extrabold text-[#1D1D1F]">0</div>
                <div class="text-[11px] text-[#6E6E73] mt-0.5">商城对比</div>
              </div>
              <div class="rounded-2xl bg-[#FBFBFD] border border-[#E5E7EB] px-3 py-2.5 text-center">
                <div id="af1StatGame" class="text-sm font-extrabold text-[#1D1D1F] leading-6 truncate">暂无存档</div>
                <div class="text-[11px] text-[#6E6E73] mt-0.5">AF1 游戏</div>
              </div>
            </div>

            <div class="text-[11px] text-[#6E6E73] flex items-center justify-between px-1 gap-2">
              <span id="af1StorageDescText">全设备云端实时同步已开启</span>
              <span id="af1LastSyncedText" class="shrink-0"></span>
            </div>

            <div id="af1AccountStatusMsg" class="hidden"></div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button id="af1SyncNowBtn" type="button" class="h-10 rounded-xl bg-[#1D1D1F] hover:bg-[#333336] text-white text-xs font-bold transition-colors">立即同步至云端</button>
              <button id="af1ExportBackupBtn" type="button" class="h-10 rounded-xl bg-[#F3F4F6] hover:bg-[#E5E7EB] border border-[#E5E7EB] text-[#1D1D1F] text-xs font-bold transition-colors">导出存档备份 (.json)</button>
              <button id="af1ImportBackupBtn" type="button" class="h-10 rounded-xl bg-[#F3F4F6] hover:bg-[#E5E7EB] border border-[#E5E7EB] text-[#1D1D1F] text-xs font-bold transition-colors">导入存档备份</button>
              <button id="af1LogoutBtn" type="button" class="h-10 rounded-xl bg-white hover:bg-[#FEF2F2] border border-[#E5E7EB] hover:border-[#FECACA] text-[#991B1B] text-xs font-bold transition-colors">退出 / 切换账号</button>
            </div>
            <input id="af1ImportFileInput" type="file" accept=".json,application/json" class="hidden" />
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(wrapper);
  }

  function renderHeaderButton() {
    const btn = document.getElementById('af1AuthBtn');
    const labelEl = document.getElementById('af1AuthBtnLabel');
    const dotEl = document.getElementById('af1AuthBtnDot');
    if (!btn || !labelEl) return;

    const user = getCurrentUser();
    if (user) {
      labelEl.textContent = shortDisplayLabel(user);
      if (dotEl) {
        dotEl.className = 'w-2 h-2 rounded-full shrink-0 ' + (user.storageMode === 'cloud' ? 'bg-[#10B981]' : 'bg-[#6B7280]');
      }
      btn.title = user.storageMode === 'cloud'
        ? `云端已登录：${user.maskedAccount}（点击管理跨设备存档）`
        : `本地已登录：${user.maskedAccount}（点击管理档案）`;
      btn.classList.add('border-[#1D1D1F]/20');
    } else {
      labelEl.textContent = '登录';
      if (dotEl) dotEl.className = 'hidden';
      btn.title = '登录或注册 AF1 账户，云端保存浏览与游戏存档';
      btn.classList.remove('border-[#1D1D1F]/20');
    }
  }

  function renderAccountStats(user) {
    if (!user) return;
    const stats = computeDataStats(user.data);
    const bm = document.getElementById('af1StatBookmarks');
    const ev = document.getElementById('af1StatEvents');
    const cp = document.getElementById('af1StatCompares');
    const gm = document.getElementById('af1StatGame');
    const avatar = document.getElementById('af1AccountAvatar');
    const meta = document.getElementById('af1AccountMeta');
    const nick = document.getElementById('af1NicknameInput');
    const synced = document.getElementById('af1LastSyncedText');
    const title = document.getElementById('af1AccountModalTitle');
    const badge = document.getElementById('af1StorageModeBadge');
    const desc = document.getElementById('af1StorageDescText');
    const syncBtn = document.getElementById('af1SyncNowBtn');

    if (bm) bm.textContent = String(stats.bookmarksCount);
    if (ev) ev.textContent = String(stats.eventsCount);
    if (cp) cp.textContent = String(stats.comparesCount);
    if (gm) gm.textContent = stats.gameText;

    const displayName = (user.nickname && user.nickname.trim()) || (user.type === 'phone' ? 'AF1 飞手' : String(user.account).split('@')[0]);
    if (title) title.textContent = displayName;
    if (avatar) avatar.textContent = displayName.charAt(0).toUpperCase();
    if (meta) meta.textContent = `${user.type === 'phone' ? '手机号' : '邮箱'}：${user.maskedAccount}`;
    if (nick) nick.value = user.nickname || '';
    if (synced) synced.textContent = '同步于 ' + formatTime(user.lastSyncedAt);

    if (user.storageMode === 'cloud') {
      if (badge) {
        badge.textContent = '云端同步';
        badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#ECFDF5] text-[#059669] border border-[#A7F3D0] whitespace-nowrap';
      }
      if (desc) desc.textContent = '云端跨设备实时同步已开启';
      if (syncBtn) syncBtn.textContent = '立即同步至云端';
    } else {
      if (badge) {
        badge.textContent = '本地账户';
        badge.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#F3F4F6] text-[#424245] border border-[#E5E7EB] whitespace-nowrap';
      }
      if (desc) desc.textContent = '仅存当前浏览器（可导出迁移）';
      if (syncBtn) syncBtn.textContent = '立即保存本地存档';
    }
  }

  function updateFormLayout() {
    const isEmail = UI_STATE.tab === 'email';
    document.querySelectorAll('[data-auth-tab]').forEach(el => {
      el.classList.toggle('is-active', el.getAttribute('data-auth-tab') === UI_STATE.tab);
    });

    const emailBar = document.getElementById('af1EmailModeBar');
    const phoneBar = document.getElementById('af1PhoneModeBar');
    const accLabel = document.getElementById('af1AuthAccountLabel');
    const accInput = document.getElementById('af1AuthAccountInput');
    const pwdGroup = document.getElementById('af1AuthPwdGroup');
    const pwdInput = document.getElementById('af1AuthPwdInput');
    const codeGroup = document.getElementById('af1AuthCodeGroup');
    const sendBtn = document.getElementById('af1SendCodeBtn');
    const submitBtn = document.getElementById('af1AuthSubmitBtn');
    const footerNote = document.getElementById('af1AuthFooterNote');
    const demoHint = document.getElementById('af1DemoCodeHint');

    if (demoHint) demoHint.classList.add('hidden');
    showInlineMessage('auth', '', 'error');

    if (emailBar) emailBar.classList.toggle('hidden', !isEmail);
    if (phoneBar) phoneBar.classList.toggle('hidden', isEmail);

    if (isEmail) {
      document.querySelectorAll('[data-email-mode]').forEach(el => {
        el.classList.toggle('is-active', el.getAttribute('data-email-mode') === UI_STATE.emailMode);
      });
      if (accLabel) accLabel.textContent = '邮箱地址';
      if (accInput) {
        accInput.type = 'email';
        accInput.placeholder = '请输入常用邮箱，如 pilot@example.com';
      }
      if (UI_STATE.emailMode === 'signin') {
        if (pwdGroup) pwdGroup.classList.remove('hidden');
        if (codeGroup) codeGroup.classList.add('hidden');
        if (pwdInput) pwdInput.placeholder = '请输入登录密码';
        if (submitBtn) submitBtn.textContent = '登录云端账户';
      } else if (UI_STATE.emailMode === 'signup') {
        if (pwdGroup) pwdGroup.classList.remove('hidden');
        if (codeGroup) codeGroup.classList.add('hidden');
        if (pwdInput) pwdInput.placeholder = '设置登录密码（至少 6 位）';
        if (submitBtn) submitBtn.textContent = '注册并同步云端存档';
      } else {
        if (pwdGroup) pwdGroup.classList.add('hidden');
        if (codeGroup) codeGroup.classList.remove('hidden');
        if (sendBtn && UI_STATE.countdown <= 0) sendBtn.textContent = '发送登录邮件';
        if (submitBtn) submitBtn.textContent = '验证码登录（或直接点邮件内链接）';
      }
      if (footerNote) {
        footerNote.innerHTML = '<span class="font-bold text-[#059669]">云端同步已开启：</span>使用邮箱登录，你的资讯收藏、赛事订阅与 AF1 游戏进度会自动保存在云端数据库，换手机、清缓存或换电脑都不丢档。';
      }
    } else {
      document.querySelectorAll('[data-phone-mode]').forEach(el => {
        el.classList.toggle('is-active', el.getAttribute('data-phone-mode') === UI_STATE.phoneMode);
      });
      if (accLabel) accLabel.textContent = '手机号';
      if (accInput) {
        accInput.type = 'tel';
        accInput.placeholder = '请输入 11 位手机号（支持 +国际区号）';
      }
      if (UI_STATE.phoneMode === 'code') {
        if (pwdGroup) pwdGroup.classList.add('hidden');
        if (codeGroup) codeGroup.classList.remove('hidden');
        if (sendBtn && UI_STATE.countdown <= 0) sendBtn.textContent = '获取验证码';
        if (submitBtn) submitBtn.textContent = '登录 / 创建本地账号';
      } else {
        if (pwdGroup) pwdGroup.classList.remove('hidden');
        if (codeGroup) codeGroup.classList.add('hidden');
        if (pwdInput) pwdInput.placeholder = '至少 6 位（未注册号码将自动创建）';
        if (submitBtn) submitBtn.textContent = '登录 / 创建本地账号';
      }
      if (footerNote) {
        footerNote.innerHTML = '<span class="font-bold text-[#1D1D1F]">本地账户模式：</span>手机号通道暂未接入付费短信商，数据保存在当前浏览器内（支持导出备份）；如需跨设备自动同步，推荐使用左侧「邮箱登录」。';
      }
    }
  }

  function openAuthModal() {
    buildModals();
    updateFormLayout();
    const modal = document.getElementById('af1AuthModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    setTimeout(() => {
      const input = document.getElementById('af1AuthAccountInput');
      if (input) input.focus();
    }, 50);
  }

  function closeAuthModal() {
    const modal = document.getElementById('af1AuthModal');
    if (modal) modal.classList.add('hidden');
  }

  function openAccountModal() {
    buildModals();
    const user = getCurrentUser();
    if (!user) {
      openAuthModal();
      return;
    }
    renderAccountStats(user);
    showInlineMessage('account', '', 'info');
    const modal = document.getElementById('af1AccountModal');
    if (modal) modal.classList.remove('hidden');
    if (user.storageMode === 'cloud') {
      syncCloudNow(true, true).then(() => {
        const latest = getCurrentUser();
        if (latest) renderAccountStats(latest);
      });
    } else {
      syncLocalSnapshot(true);
    }
  }

  function closeAccountModal() {
    const modal = document.getElementById('af1AccountModal');
    if (modal) modal.classList.add('hidden');
  }

  function startCountdown(defaultLabel) {
    UI_STATE.countdown = 60;
    const btn = document.getElementById('af1SendCodeBtn');
    if (UI_STATE.countdownTimer) clearInterval(UI_STATE.countdownTimer);
    const tick = () => {
      if (!btn) return;
      if (UI_STATE.countdown <= 0) {
        clearInterval(UI_STATE.countdownTimer);
        UI_STATE.countdownTimer = null;
        btn.disabled = false;
        btn.textContent = defaultLabel || '重新发送';
        btn.classList.remove('opacity-60', 'cursor-not-allowed');
      } else {
        btn.disabled = true;
        btn.textContent = `${UI_STATE.countdown}s 后重发`;
        btn.classList.add('opacity-60', 'cursor-not-allowed');
        UI_STATE.countdown -= 1;
      }
    };
    tick();
    UI_STATE.countdownTimer = setInterval(tick, 1000);
  }

  async function handleSendCode() {
    const raw = (document.getElementById('af1AuthAccountInput') || {}).value || '';
    const sendBtn = document.getElementById('af1SendCodeBtn');

    if (UI_STATE.tab === 'email') {
      const email = normalizeEmail(raw);
      if (!isValidEmail(email)) {
        showInlineMessage('auth', '请输入正确的邮箱地址', 'error');
        return;
      }
      if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.textContent = '发送中...';
      }
      try {
        const otpRedirect = encodeURIComponent(CFG.siteUrl);
        await sbAuthFetch(`/auth/v1/otp?redirect_to=${otpRedirect}`, {
          method: 'POST',
          body: JSON.stringify({
            email,
            create_user: true
          })
        });
        showInlineMessage('auth', '登录邮件已发送！请前往邮箱点击登录链接（或输入邮件中的 6 位验证码），点击链接后会自动跳回本站并登录。', 'success');
        startCountdown('重新发送邮件');
      } catch (e) {
        if (sendBtn) {
          sendBtn.disabled = false;
          sendBtn.textContent = '发送登录邮件';
        }
        showInlineMessage('auth', e.message, 'error');
      }
      return;
    }

    // 手机号本地演示验证码
    const phone = normalizePhone(raw);
    if (!isValidPhone(phone)) {
      showInlineMessage('auth', '请输入正确的 11 位手机号（或含 + 的国际区号）', 'error');
      return;
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    UI_STATE.demoCode = code;
    UI_STATE.demoTarget = 'phone:' + phone;
    UI_STATE.demoExpireAt = Date.now() + 5 * 60 * 1000;
    showInlineMessage('auth', '', 'info');
    const hint = document.getElementById('af1DemoCodeHint');
    if (hint) {
      hint.textContent = `本地模式演示验证码：${code}（无需短信通道，5 分钟内有效）`;
      hint.classList.remove('hidden');
    }
    const codeInput = document.getElementById('af1AuthCodeInput');
    if (codeInput) codeInput.focus();
    startCountdown('重新获取');
  }

  async function handleAuthSubmit(evt) {
    evt.preventDefault();
    const raw = (document.getElementById('af1AuthAccountInput') || {}).value || '';
    const mergeGuest = Boolean((document.getElementById('af1MergeGuestCheckbox') || {}).checked);
    const submitBtn = document.getElementById('af1AuthSubmitBtn');
    const origBtnText = submitBtn ? submitBtn.textContent : '';

    const setBusy = busy => {
      if (!submitBtn) return;
      submitBtn.disabled = busy;
      submitBtn.textContent = busy ? '处理中...' : origBtnText;
      submitBtn.classList.toggle('opacity-70', busy);
    };

    if (UI_STATE.tab === 'email') {
      const email = normalizeEmail(raw);
      if (!isValidEmail(email)) {
        showInlineMessage('auth', '请输入正确的邮箱地址', 'error');
        return;
      }

      if (UI_STATE.emailMode === 'signin') {
        const pwd = (document.getElementById('af1AuthPwdInput') || {}).value || '';
        if (pwd.length < 6) {
          showInlineMessage('auth', '请输入至少 6 位登录密码', 'error');
          return;
        }
        setBusy(true);
        try {
          const data = await sbAuthFetch('/auth/v1/token?grant_type=password', {
            method: 'POST',
            body: JSON.stringify({ email, password: pwd })
          });
          await finalizeCloudLogin(data, mergeGuest);
        } catch (e) {
          showInlineMessage('auth', e.message, 'error');
        } finally {
          setBusy(false);
        }
        return;
      }

      if (UI_STATE.emailMode === 'signup') {
        const pwd = (document.getElementById('af1AuthPwdInput') || {}).value || '';
        if (pwd.length < 6) {
          showInlineMessage('auth', '请设置至少 6 位密码', 'error');
          return;
        }
        setBusy(true);
        try {
          const signupRedirect = encodeURIComponent(CFG.siteUrl);
          const data = await sbAuthFetch(`/auth/v1/signup?redirect_to=${signupRedirect}`, {
            method: 'POST',
            body: JSON.stringify({
              email,
              password: pwd
            })
          });
          if (data && data.access_token && data.user) {
            await finalizeCloudLogin(data, mergeGuest);
          } else {
            showInlineMessage('auth', '注册申请已提交！请前往邮箱查收确认邮件，点击确认链接后会自动跳转回本站并完成登录。', 'success');
          }
        } catch (e) {
          showInlineMessage('auth', e.message, 'error');
        } finally {
          setBusy(false);
        }
        return;
      }

      // 邮箱 OTP 验证码校验
      const token = ((document.getElementById('af1AuthCodeInput') || {}).value || '').trim();
      if (!token) {
        showInlineMessage('auth', '请先点击「发送登录邮件」，可填写邮件内 6 位验证码或直接点击邮件中的登录链接', 'info');
        return;
      }
      setBusy(true);
      try {
        const data = await sbAuthFetch('/auth/v1/verify', {
          method: 'POST',
          body: JSON.stringify({ email, token, type: 'email' })
        });
        if (data && data.access_token && data.user) {
          await finalizeCloudLogin(data, mergeGuest);
        } else {
          showInlineMessage('auth', '验证成功，请重新登录', 'success');
        }
      } catch (e) {
        showInlineMessage('auth', e.message, 'error');
      } finally {
        setBusy(false);
      }
      return;
    }

    // 手机号本地账户登录
    const phone = normalizePhone(raw);
    if (!isValidPhone(phone)) {
      showInlineMessage('auth', '请输入正确的 11 位手机号（或含 + 的国际区号）', 'error');
      return;
    }
    const userId = 'phone:' + phone;
    const users = loadLocalUsers();
    let user = users[userId];
    const guestSnapshot = captureCurrentWorkspaceData();

    if (UI_STATE.phoneMode === 'code') {
      const entered = ((document.getElementById('af1AuthCodeInput') || {}).value || '').trim();
      if (!entered || !UI_STATE.demoCode || UI_STATE.demoTarget !== userId) {
        showInlineMessage('auth', '请先获取并填写 6 位验证码', 'error');
        return;
      }
      if (Date.now() > UI_STATE.demoExpireAt) {
        showInlineMessage('auth', '验证码已过期，请重新获取', 'error');
        return;
      }
      if (entered !== UI_STATE.demoCode) {
        showInlineMessage('auth', '验证码不正确，请核对提示中的 6 位数字', 'error');
        return;
      }
      if (!user) {
        user = {
          id: userId,
          type: 'phone',
          account: phone,
          maskedAccount: maskAccount('phone', phone),
          nickname: '',
          pwdHash: '',
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
          lastSyncedAt: new Date().toISOString(),
          data: {}
        };
      }
    } else {
      const pwd = (document.getElementById('af1AuthPwdInput') || {}).value || '';
      if (pwd.length < 6) {
        showInlineMessage('auth', '密码长度至少为 6 位', 'error');
        return;
      }
      const pwdHash = await hashPassword(pwd, userId);
      if (user) {
        if (!user.pwdHash) user.pwdHash = pwdHash;
        else if (user.pwdHash !== pwdHash) {
          showInlineMessage('auth', '密码错误，请重试或切换验证码快捷登录', 'error');
          return;
        }
      } else {
        user = {
          id: userId,
          type: 'phone',
          account: phone,
          maskedAccount: maskAccount('phone', phone),
          nickname: '',
          pwdHash,
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
          lastSyncedAt: new Date().toISOString(),
          data: {}
        };
      }
    }

    if (!getCloudSession() && !getLocalSession() && hasAnyData(guestSnapshot)) {
      try { localStorage.setItem(GUEST_BACKUP_KEY, JSON.stringify(guestSnapshot)); } catch (e) {}
    }

    saveCloudSession(null);
    user.data = mergeGuest ? mergeWorkspaceData(user.data, guestSnapshot) : (user.data || {});
    user.lastLoginAt = new Date().toISOString();
    user.lastSyncedAt = new Date().toISOString();
    users[userId] = user;
    saveLocalUsers(users);
    localStorage.setItem(LOCAL_SESSION_KEY, JSON.stringify({ userId, loginAt: new Date().toISOString() }));
    applyWorkspaceData(user.data);
    renderHeaderButton();
    closeAuthModal();
    showToast(`欢迎回来，${shortDisplayLabel(user)}，正在载入存档...`);
    setTimeout(() => location.reload(), 420);
  }

  async function handleSaveNickname() {
    const user = getCurrentUser();
    if (!user) return;
    const nick = ((document.getElementById('af1NicknameInput') || {}).value || '').trim().slice(0, 16);

    if (user.storageMode === 'cloud') {
      try {
        await sbUpsertRemoteProfile(null, nick, captureCurrentWorkspaceData(), false);
        renderHeaderButton();
        renderAccountStats(getCurrentUser());
        showInlineMessage('account', '昵称已同步至云端', 'success');
      } catch (e) {
        showInlineMessage('account', e.message || '昵称保存失败', 'error');
      }
      return;
    }

    const users = loadLocalUsers();
    if (users[user.id]) {
      users[user.id].nickname = nick;
      users[user.id].lastSyncedAt = new Date().toISOString();
      saveLocalUsers(users);
      renderHeaderButton();
      renderAccountStats(getCurrentUser());
      showInlineMessage('account', '昵称已更新', 'success');
    }
  }

  async function handleExportBackup() {
    const user = getCurrentUser();
    if (!user) return;
    const data = captureCurrentWorkspaceData();
    const exportObj = {
      format: 'af1-account-backup-v1',
      exportedAt: new Date().toISOString(),
      account: {
        type: user.type,
        account: user.account,
        nickname: user.nickname || ''
      },
      data
    };
    const blob = new Blob([JSON.stringify(exportObj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    a.href = url;
    a.download = `af1-backup-${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showInlineMessage('account', '已导出完整存档备份文件', 'success');
  }

  function handleImportFile(evt) {
    const file = evt.target.files && evt.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const parsed = safeParse(String(reader.result || ''), null);
      if (!parsed || parsed.format !== 'af1-account-backup-v1' || typeof parsed.data !== 'object') {
        showInlineMessage('account', '备份文件格式不正确，请选择 AF1 导出的 .json 文件', 'error');
        return;
      }
      const user = getCurrentUser();
      if (!user) return;
      const merged = mergeWorkspaceData(parsed.data, {});
      applyWorkspaceData(merged);

      if (user.storageMode === 'cloud') {
        try {
          const nick = user.nickname || (parsed.account && parsed.account.nickname) || '';
          await sbUpsertRemoteProfile(null, nick, merged, false);
        } catch (e) {}
      } else {
        const users = loadLocalUsers();
        if (users[user.id]) {
          users[user.id].data = merged;
          users[user.id].lastSyncedAt = new Date().toISOString();
          saveLocalUsers(users);
        }
      }
      showToast('存档导入成功，正在刷新页面...');
      setTimeout(() => location.reload(), 450);
    };
    reader.readAsText(file, 'utf-8');
    evt.target.value = '';
  }

  async function handleLogout() {
    const user = getCurrentUser();
    if (user && user.storageMode === 'cloud') {
      const s = await ensureValidCloudToken();
      try {
        await sbUpsertRemoteProfile(s, user.nickname || '', captureCurrentWorkspaceData(), false);
      } catch (e) {}
      if (s) {
        try {
          await sbAuthFetch('/auth/v1/logout', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + s.access_token }
          });
        } catch (e) {}
      }
      saveCloudSession(null);
    } else if (user) {
      syncLocalSnapshot(true);
      localStorage.removeItem(LOCAL_SESSION_KEY);
    }

    const guestBackup = safeParse(localStorage.getItem(GUEST_BACKUP_KEY), null);
    applyWorkspaceData(guestBackup || {});
    renderHeaderButton();
    closeAccountModal();
    showToast('已退出登录，正在刷新...');
    setTimeout(() => location.reload(), 400);
  }

  function bindEvents() {
    const headerBtn = document.getElementById('af1AuthBtn');
    if (headerBtn) {
      headerBtn.addEventListener('click', () => {
        playClickSound();
        if (getCurrentUser()) openAccountModal();
        else openAuthModal();
      });
    }

    document.addEventListener('click', evt => {
      const target = evt.target;
      if (!target) return;

      if (target.id === 'af1AuthCloseBtn' || target.id === 'af1AuthModal') {
        closeAuthModal();
        return;
      }
      if (target.id === 'af1AccountCloseBtn' || target.id === 'af1AccountModal') {
        closeAccountModal();
        return;
      }
      const tabBtn = target.closest('[data-auth-tab]');
      if (tabBtn) {
        UI_STATE.tab = tabBtn.getAttribute('data-auth-tab');
        updateFormLayout();
        return;
      }
      const emBtn = target.closest('[data-email-mode]');
      if (emBtn) {
        UI_STATE.emailMode = emBtn.getAttribute('data-email-mode');
        updateFormLayout();
        return;
      }
      const phBtn = target.closest('[data-phone-mode]');
      if (phBtn) {
        UI_STATE.phoneMode = phBtn.getAttribute('data-phone-mode');
        updateFormLayout();
        return;
      }
      if (target.id === 'af1SendCodeBtn') {
        handleSendCode();
        return;
      }
      if (target.id === 'af1SaveNicknameBtn') {
        handleSaveNickname();
        return;
      }
      if (target.id === 'af1SyncNowBtn') {
        const u = getCurrentUser();
        if (u && u.storageMode === 'cloud') {
          showInlineMessage('account', '正在同步至云端...', 'info');
          syncCloudNow(false, true);
        } else {
          syncLocalSnapshot(false);
        }
        return;
      }
      if (target.id === 'af1ExportBackupBtn') {
        handleExportBackup();
        return;
      }
      if (target.id === 'af1ImportBackupBtn') {
        const fi = document.getElementById('af1ImportFileInput');
        if (fi) fi.click();
        return;
      }
      if (target.id === 'af1LogoutBtn') {
        handleLogout();
      }
    });

    document.addEventListener('submit', evt => {
      if (evt.target && evt.target.id === 'af1AuthForm') {
        handleAuthSubmit(evt);
      }
    });

    document.addEventListener('change', evt => {
      if (evt.target && evt.target.id === 'af1ImportFileInput') {
        handleImportFile(evt);
      }
    });

    document.addEventListener('keydown', evt => {
      if (evt.key === 'Escape') {
        closeAuthModal();
        closeAccountModal();
      }
    });

    // 页面离开 / 隐藏 / 定时自动同步
    const flushOnLeave = () => {
      const u = getCurrentUser();
      if (!u) return;
      if (u.storageMode === 'cloud') {
        const s = getCloudSession();
        if (s) {
          const cur = captureCurrentWorkspaceData();
          if (JSON.stringify(cur) !== UI_STATE.lastPushedSig) {
            sbUpsertRemoteProfile(s, u.nickname || '', cur, true).catch(() => {});
          }
        }
      } else {
        syncLocalSnapshot(true);
      }
    };

    window.addEventListener('pagehide', flushOnLeave);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushOnLeave();
    });

    if (!UI_STATE.syncTimer) {
      UI_STATE.syncTimer = setInterval(() => {
        const u = getCurrentUser();
        if (!u) return;
        if (u.storageMode === 'cloud') syncCloudNow(true, false);
        else syncLocalSnapshot(true);
      }, 12000);
    }
  }

  async function init() {
    injectStyles();
    buildModals();
    renderHeaderButton();
    bindEvents();

    const handledRedirect = await handleAuthCallbackHashIfPresent();
    if (handledRedirect) return;

    const u = getCurrentUser();
    if (u && u.storageMode === 'cloud') {
      syncCloudNow(true, true).then(() => renderHeaderButton());
    } else if (u) {
      syncLocalSnapshot(true);
    }
  }

  window.AF1Auth = {
    openLogin: openAuthModal,
    openAccount: openAccountModal,
    getCurrentUser,
    syncNow: () => {
      const u = getCurrentUser();
      if (u && u.storageMode === 'cloud') return syncCloudNow(false, true);
      return syncLocalSnapshot(false);
    },
    logout: handleLogout
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
