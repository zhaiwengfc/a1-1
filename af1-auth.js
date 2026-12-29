/**
 * AF1 账户与云端存档同步模块 (af1-auth.js)
 * 邮箱云端登录（Supabase Auth + PostgREST）：密码登录 / 免密登录，按账户隔离，按需同步浏览与 AF1 游戏存档；
 * 账户中心内置独立的 JSON 导出/导入数据迁移工具。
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
  const LOCAL_USERS_KEY = 'af1_auth_users_v1';
  const LOCAL_SESSION_KEY = 'af1_auth_session_v1';
  const UI_STATE = {
    emailMode: 'otp', // 'otp' | 'signin'
    countdown: 0,
    countdownTimer: null,
    syncTimer: null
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

  const ws = window.AF1Workspace;
  const captureCurrentWorkspaceData = () => ws.current().data;
  const getCloudProfileCache = () => ws.canWrite() && ws.owner ? ws.current().base : null;
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  function validate(data) {
    if (!object(data)) throw Error('存档格式异常，已暂停同步');
    for (const k of ws.keys) {
      if (!(k in data)) continue;
      const value = typeof data[k] === 'string' && safeParse(data[k],null);
      const valid = k === ws.game ? object(value) && Number.isFinite(value.coins) && value.coins >= 0
        : k === 'af1_mall_pkg_map_v1' ? object(value) : Array.isArray(value);
      if (!valid) throw Error('存档内容异常，已暂停同步');
    }
    return data;
  }
  function checked(row,s) {
    if (row?.user_id !== s.user.id || !Number.isFinite(Date.parse(row.updated_at))) {
      throw Error('云端账号或版本不匹配，已停止同步');
    }
    validate(row.workspace_data);
    return row;
  }
  const same = (a,b) => ws.signature(a) === ws.signature(b);
  const select = (d,keys) => Object.fromEntries(keys.filter(k => k in d).map(k => [k,d[k]]));
  // Base-aware membership preserves a removal even when the other device adds an item.
  function mergeList(k,b,l,r) {
    const reading = k === 'af1_reading_dock_v1';
    const byId = items => new Map(items.map(item => [reading ? item.id : item,item]));
    const [base,left,right] = [b,l,r].map(byId);
    const out = [];
    for (const id of new Set([...left.keys(),...right.keys()])) {
      if (base.has(id) && (!left.has(id) || !right.has(id))) continue;
      const a = left.get(id), c = right.get(id);
      out.push(reading && c && (!a || c.updatedAt > a.updatedAt) ? c : a ?? c);
    }
    if (reading) return out.sort((a,b) => b.updatedAt - a.updatedAt).slice(0,3);
    return k === 'af1_global_search_history_v1' ? out.slice(0,6) : out;
  }
  function reconcile(record,remote,choice,review=[]) {
    const local = validate(record.data), cloud = remote.workspace_data;
    const base = validate(record.base?.workspace_data || {});
    const result = {...cloud}, conflicts = [];
    for (const k of ws.keys) {
      if (k === ws.slots) continue;
      const group = k === ws.ids ? [ws.slots,k] : [k];
      const [b,l,r] = [base,local,cloud].map(d => select(d,group));
      if (same(l,r)) continue;
      if (review.includes(k)) {
        conflicts.push(k);
        if (choice==='local') {
          group.forEach(key=>delete result[key]);
          Object.assign(result,l);
        }
        continue;
      }
      if (same(l,b)) continue;
      if (record.migrated && k === ws.ids && l[ws.ids] === b[ws.ids] && !b[ws.slots] && !r[ws.slots]) {
        const target = safeParse(l[ws.slots],[]).filter(Boolean).map(slot => slot.productId);
        if (target.length && JSON.stringify(target) === JSON.stringify(safeParse(r[ws.ids],[]))) result[ws.slots] = l[ws.slots];
        continue;
      }
      if (record.base && same(r,b) && !record.migrated) {
        group.forEach(key => delete result[key]);
        Object.assign(result,l);
        continue;
      }
      if (record.base && !record.migrated && k !== ws.game && k !== ws.ids) {
        if (k !== 'af1_mall_pkg_map_v1') {
          result[k] = JSON.stringify(mergeList(k,...[b,l,r].map(d => safeParse(d[k],[]))));
          continue;
        }
        const [old,left,right] = [b,l,r].map(d => safeParse(d[k],{}));
        const merged = {...right};
        let ambiguous = false;
        for (const id of new Set([...Object.keys(old),...Object.keys(left)])) {
          if (left[id] === old[id]) continue;
          if (right[id] !== old[id] && left[id] !== right[id]) ambiguous = true;
          merged[id] = left[id];
        }
        if (!ambiguous) { result[k] = JSON.stringify(merged); continue; }
      }
      conflicts.push(k);
      if (choice === 'local') {
        group.forEach(key => delete result[key]);
        Object.assign(result,l);
      }
    }
    return {result, conflicts};
  }

  function computeDataStats(data) {
    const d = data && typeof data === 'object' ? data : {};
    const bookmarks = safeParse(d.a1_portal_bookmarks, []);
    const events = safeParse(d.af1_subscribed_events_v1, []);
    const compares = safeParse(d.af1_mall_compare_ids, []);
    return {
      bookmarksCount: Array.isArray(bookmarks) ? bookmarks.length : 0,
      eventsCount: Array.isArray(events) ? events.length : 0,
      comparesCount: Array.isArray(compares) ? compares.length : 0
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

  function translateSupabaseError(rawMsg) {
    const m = String(rawMsg || '').toLowerCase();
    if (m.includes('invalid login credentials')) return '邮箱或密码不正确；如尚未设置密码，请先使用「免密登录」并在个人中心设置密码';
    if (m.includes('different from the old password')) return '新密码不能与当前密码相同';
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
    const res = await fetchWithTimeout(CFG.supabaseUrl + path, Object.assign({}, opts, { headers }),10000);
    const text = await res.text();
    const json = safeParse(text, {});
    if (!res.ok) {
      const errMsg = json.error_description || json.msg || json.message || json.error || `HTTP ${res.status}`;
      throw new Error(translateSupabaseError(errMsg));
    }
    return json;
  }

  function ensureValidCloudToken() {
    return locked('refresh',async () => {
      const s = getCloudSession();
      if (!s || s.user.id !== ws.owner || !ws.canWrite()) return null;
      if (Date.now() < s.expires_at - 60000) return s;
      if (!s.refresh_token) throw Error('请重新登录当前账号');
      const fresh = await sbAuthFetch('/auth/v1/token?grant_type=refresh_token',{
        method:'POST',body:JSON.stringify({refresh_token:s.refresh_token})
      });
      if (!fresh.access_token || fresh.user?.id !== s.user.id || !ws.canWrite()) throw Error('登录状态变化，请重新验证');
      if (getCloudSession()?.refresh_token === s.refresh_token) saveCloudSession(fresh);
      return getCloudSession();
    });
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const opts = Object.assign({}, options || {});
    if (typeof AbortController === 'undefined' || !timeoutMs || opts.keepalive) {
      return fetch(url, opts);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    opts.signal = ctrl.signal;
    try {
      return await fetch(url, opts);
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new Error('请求云端超时，请检查网络后重试');
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 区分「确实不存在云端记录」与「读取云端失败」：
   * - 成功且有记录：{ ok: true, found: true, profile }
   * - 成功且无记录：{ ok: true, found: false, profile: null }
   * - 网络/超时/权限/服务端异常：抛出 Error（绝不静默返回 null 伪装成新用户）
   */
  async function sbFetchRemoteProfile(session) {
    const s = session || await ensureValidCloudToken();
    if (!s) throw new Error('云端登录凭证已失效，请重新登录');
    const url = `${CFG.supabaseUrl}/rest/v1/af1_user_profiles?user_id=eq.${encodeURIComponent(s.user.id)}&select=user_id,email,nickname,workspace_data,updated_at`;
    const res = await fetchWithTimeout(url, {
      method: 'GET', cache:'no-store',
      headers: {
        apikey: CFG.supabasePublishableKey,
        Authorization: 'Bearer ' + s.access_token,
        Accept: 'application/json'
      }
    }, 10000);
    if (!res.ok) {
      throw Error('读取云端存档失败（HTTP ' + res.status + '）');
    }
    const text = await res.text();
    const rows = safeParse(text, null);
    if (!Array.isArray(rows)) {
      throw new Error('云端返回数据格式异常，已中止同步以保护存档');
    }
    if (rows.length > 1) throw Error('云端返回多条记录，已中止同步');
    if (rows.length) return {ok:true,found:true,profile:checked(rows[0],s)};
    return {ok:true,found:false,profile:null};
  }

  // Only the login path may create a profile, and only after a successful empty GET.
  async function submit(s, remote, data, nickname, leaving) {
    const insert = !remote;
    const query = insert ? '' : '?user_id=eq.' + encodeURIComponent(s.user.id) +
      '&updated_at=eq.' + encodeURIComponent(remote.updated_at);
    const body = {
      email:s.user.email || '', nickname:nickname || '', workspace_data:validate(data),
      updated_at:new Date(Math.max(Date.now(),insert ? 0 : Date.parse(remote.updated_at)+1)).toISOString()
    };
    if (insert) body.user_id = s.user.id;
    const res = await fetchWithTimeout(CFG.supabaseUrl + '/rest/v1/af1_user_profiles' + query, {
      method:insert ? 'POST' : 'PATCH',
      keepalive:!!leaving && new Blob([JSON.stringify(body)]).size < 60000,
      headers:{apikey:CFG.supabasePublishableKey, Authorization:'Bearer '+s.access_token,
        'Content-Type':'application/json', Prefer:'return=representation'},
      body:JSON.stringify(body)
    },10000);
    if (insert && res.status === 409) return null;
    if (!res.ok) throw Error('云端未能保存（HTTP '+res.status+'），已保留本机进度');
    const rows = await res.json();
    if (!insert && Array.isArray(rows) && !rows.length) return null;
    if (!Array.isArray(rows) || rows.length !== 1) throw Error('云端尚未确认保存');
    const saved = checked(rows[0],s);
    if (!same(saved.workspace_data,data) || saved.updated_at === remote?.updated_at) throw Error('云端回执不一致，请重试');
    return saved;
  }

  const locked = (name,fn) => navigator.locks ? navigator.locks.request('af1-'+name,fn) : fn();
  let chain = Promise.resolve();
  function serial(fn) {
    const job = chain.then(() => locked('workspace',fn));
    chain = job.catch(() => {});
    return job;
  }
  function refreshPage() {
    ws.freeze();
    setTimeout(() => location.reload(),180);
  }
  function finalizeCloudLogin(s) {
    return serial(async () => {
      try {
        if (!s?.user?.id || !s.access_token || !ws.canWrite()) throw Error('登录凭证无效，请刷新重试');
        const id = s.user.id;
        if (ws.owner && ws.owner !== id) throw Error('请先退出当前账号再切换');
        let {profile} = await sbFetchRemoteProfile(s);
        const existing = ws.read(id);
        if (!profile && existing?.base) throw Error('原有云档暂不可用，未创建空档');
        if (!profile) profile = await submit(s,null,{},'',false) || (await sbFetchRemoteProfile(s)).profile;
        if (!profile) throw Error('云端没有确认创建存档');
        if (!existing || (existing.base?.user_id === id && same(existing.data,existing.base.workspace_data))) {
          ws.write(id,{base:profile,data:profile.workspace_data});
        }
        if (!ws.canWrite()) return false;
        localStorage.removeItem(LOCAL_SESSION_KEY);
        saveCloudSession(s);
        history.replaceState(null,'',location.pathname+'#game');
        refreshPage();
        return true;
      } catch(e) {
        if (document.getElementById('af1AuthModal').classList.contains('hidden')) openAuthModal();
        showInlineMessage('auth',e.message+'。原有进度已保留','error');
        showToast('登录未完成，已保留原有数据');
        return false;
      }
    });
  }

  // The acknowledged base belongs to reconciliation. Only a verified fetch
  // or write response can supply a current cloud version to the account UI.
  const ac = id => document.getElementById(id);
  const labels = {
    synced:['已同步','check'], syncing:['同步中','sync'],
    offline:['离线待同步','offline'], conflict:['存档冲突','warning'],
    pending:['待同步','warning'], local:['本地账户','device']
  };
  function icon(name) {
    const path = {
      pilot:'M3 16v-4a9 9 0 0 1 18 0v5l-8 3H4l-1-4Zm18-6H10l2 5h9M6 12h1',
      close:'M6 6l12 12M18 6 6 18', down:'M6 9l6 6 6-6',
      check:'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0M8 12l3 3 5-6',
      sync:'M4 11a8 8 0 0 1 14-4l2 3M20 5v5h-5M20 13a8 8 0 0 1-14 4l-2-3M4 19v-5h5',
      offline:'M3 3l18 18M6 9a5 5 0 0 0 1 10h9M10 5a7 7 0 0 1 9 6 4 4 0 0 1 2 6',
      warning:'M12 3 2 20h20L12 3Zm0 6v5m0 3h.01',
      star:'m12 3 3 6 6.5 1-4.8 4.6 1.1 6.4-5.8-3-5.8 3 1-6.4L2.5 10 9 9Z',
      flag:'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
      compare:'M3 5h7v14H3zM14 5h7v14h-7z',
      device:'M6 4q0-2 2-2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2zM11 18h2',
      cloud:'M7 19a5 5 0 0 1-1-10 7 7 0 0 1 13 2 4 4 0 0 1-1 8Z',
      person:'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 6 0 0 1 16 0v2',
      folder:'M3 19V5h7l2 3h9v11H3ZM3 11h18',
      download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
      upload:'M12 15V3M7 8l5-5 5 5M4 15v5h16v-5'
    }[name];
    return `<svg aria-hidden="true" class="ac-svg ${name==='sync'?'ac-spin':''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  }
  const paints = {ion:['离子绿','#90c916'],arctic:['冰川蓝','#3487ff'],dive:['俯冲橙','#ff8027']};
  function gameView(data) {
    const g = safeParse(data[ws.game],null);
    const skin = Object.hasOwn(paints,g?.activeLivery) ? g.activeLivery : 'ion';
    const [paint,color] = paints[skin];
    const tier = /^body([1-5])$/.exec(g?.craftLoadout?.equipped?.body)?.[1] || '3';
    const count = x => Number.isFinite(x) ? x.toLocaleString('zh-CN') : '0';
    return {exists:!!g,coins:count(g?.coins),paint,color,round:count(g?.round || 1),
      points:count(g?.seasonPoints?.p0 ?? g?.playerPoints ?? g?.points ?? g?.seasonPoints),
      races:count(g?.racesCompleted), wins:count(g?.winsCount), time:g?.savedAt,
      image:`./game-assets/ax07-v2/${skin}/cards/full${tier}.webp`};
  }
  function stamp(value) {
    const d = new Date(value);
    if (!value || !Number.isFinite(d.getTime())) return '';
    const two = n => String(n).padStart(2,'0');
    return two(d.getMonth()+1)+'-'+two(d.getDate())+' '+[d.getHours(),d.getMinutes(),d.getSeconds()].map(two).join(':');
  }
  function addPaint(el,g,text) {
    const sample = document.createElement('i');
    sample.className = 'ac-paint';
    sample.style.setProperty('--paint',g.color);
    el.replaceChildren(sample,document.createTextNode(text));
  }
  function drawVersion(id,data,fields,serverTime) {
    const box = ac(id);
    box.replaceChildren();
    const add = (tag,text) => {
      const node = document.createElement(tag);
      node.textContent = text;
      box.append(node);
      return node;
    };
    if (fields.includes(ws.game)) {
      const g = gameView(data);
      if (g.exists) {
        const pic=add('img','');
        pic.alt=''; pic.src=g.image;
        addPaint(add('b',''),g,g.paint);
        add('span',g.coins+' 币');
        add('span','第 '+g.round+' 站 · '+g.points+' 积分');
      } else add('b','无游戏存档');
      const time = stamp(serverTime || g.time);
      if (time) add('time',time);
    }
    for (const k of fields) {
      if (k===ws.game) continue;
      if (k===ws.ids) {
        const slots = safeParse(data[ws.slots],[]).filter(Boolean);
        const items = slots.length ? slots.map(item=>item.productId+' · 套装 '+(Number(item.pkgIndex)+1)) : safeParse(data[k],[]);
        add('span','商城对比 · '+(items.join('、')||'无'));
      } else if (k==='af1_mall_pkg_map_v1') {
        const choices = Object.entries(safeParse(data[k],{})).map(([key,i])=>key+' · 套装 '+(Number(i)+1));
        add('span',choices.join('、') || '未选套餐');
      } else {
        const names = {a1_portal_bookmarks:'资讯收藏',af1_reading_dock_v1:'阅读记录',af1_subscribed_events_v1:'赛事订阅',af1_global_search_history_v1:'搜索历史',af1_read_notifications_v1:'已读通知'};
        add('span',(names[k]||'浏览记录')+' · '+safeParse(data[k],[]).length+' 项');
      }
    }
  }
  let observed = null, busy = false, phase = 'syncing', reason = '', conflict = null;
  let retryAt = 0, failures = 0, lastRead = 0;
  const isOffline = () => navigator.onLine === false;
  function status(next, message='') {
    phase=next;
    reason=message;
    renderSync();
  }
  function renderSync() {
    if (!ws.canWrite()) return;
    const mode = !ws.owner ? 'local' : conflict ? 'conflict' : isOffline() ? 'offline' : phase;
    const [label,glyph] = labels[mode];
    const header = ac('af1AuthBtn');
    if (header && ws.owner) {
      const dot = ac('af1AuthBtnDot');
      if (header.dataset.acState !== mode || !dot?.firstElementChild) {
        header.dataset.acState = mode;
        if (dot) { dot.className=''; dot.innerHTML=icon(glyph); }
      }
      const title='账户中心 · '+label;
      header.title=title;
      header.setAttribute('aria-label',title);
      const name = ac('af1AuthBtnLabel');
      if (name) name.textContent = mode==='synced' ? header.dataset.shortName || '账户' : label;
    }
    const modal = ac('af1AccountModal');
    if (!modal || modal.classList.contains('hidden')) return;
    const user=getCurrentUser();
    if (!user) return;
    const sheet = modal.querySelector('.ac-sheet');
    sheet.dataset.acState=mode;
    const badge = ac('af1StorageModeBadge');
    if (badge.textContent!==label) badge.innerHTML=icon(glyph)+label;
    sheet.toggleAttribute('data-conflict',!!conflict);
    ac('af1Conflict').hidden = !conflict;
    ac('acConflictBackup').hidden = !conflict;
    ac('acMain').hidden = !!conflict;
    sheet.toggleAttribute('data-retry',!!failures);
    const maybeStale = conflict && conflict.sig!==ws.signature(user.data);
    if (conflict) {
      // Always pair the exact two snapshots checked during this comparison.
      if (ac('af1Conflict')._comparison !== conflict) {
        ac('af1Conflict')._comparison=conflict;
        drawVersion('acLocalData',conflict.local,conflict.fields);
        drawVersion('acRemoteData',conflict.remote.workspace_data,conflict.fields,conflict.version);
        ac('acConflictHelp').textContent = conflict.fields.includes(ws.game)
          ? '两端都修改了游戏进度。选定后，另一份游戏进度将被替换。'
          : '两端的记录存在差异。所选版本会替换另一端的冲突项。';
      }
      const blocked=busy || isOffline() || maybeStale;
      ac('af1KeepLocal').disabled=blocked;
      ac('af1KeepCloud').disabled=blocked;
      ac('acChoiceInfo').textContent=isOffline() ? '已离线。联网后将重新核对两个版本。'
        : busy ? '正在核对最新版本…' : maybeStale ? '本机内容已变更，正在重新核对。'
        : reason || '确认前，两个版本均会保留。';
      return;
    }
    ac('af1Conflict')._comparison=null;
    const g=gameView(user.data);
    const stats=computeDataStats(user.data);
    ac('af1StatBookmarks').textContent=stats.bookmarksCount;
    ac('af1StatEvents').textContent=stats.eventsCount;
    ac('af1StatCompares').textContent=stats.comparesCount;
    ac('af1StatGame').textContent=g.points;
    ac('acRaces').textContent=g.races;
    ac('acWins').textContent=g.wins;
    ac('acBalanceTitle').textContent=g.exists?'游戏币':'AF1 游戏';
    ac('acBalance').textContent=g.exists?g.coins:'暂无存档';
    ac('acBalance').classList.toggle('ac-wide',!g.exists||g.coins.length>7);
    if (g.exists) addPaint(ac('acLivery'),g,g.paint+' · 第 '+g.round+' 站');
    else ac('acLivery').textContent='首次操作后保存';
    const img=ac('acPlane');
    if (img.getAttribute('src')!==g.image) img.src=g.image;
    const stampEl=ac('af1LastSyncedText');
    stampEl.textContent='';
    const hint=ac('af1StorageDescText');
    if (mode==='synced' && observed) {
      hint.textContent='云档更新于';
      stampEl.textContent=stamp(observed.updated_at);
    } else if (mode==='offline') {
      hint.textContent='本机进度已保留，联网后自动核对';
    } else if (mode==='local') {
      hint.textContent='仅保存在当前浏览器';
    } else hint.textContent=reason || '正在核对本机与云端进度…';
    const sync=ac('af1SyncNowBtn');
    sync.disabled=busy || (mode!=='local' && isOffline());
    sync.innerHTML=icon('sync')+(mode==='local'?'保存到本机':mode==='offline'?'等待联网':busy?'正在同步':'立即同步');
    ac('af1LogoutBtn').disabled=busy;
    ac('af1ImportBackupBtn').disabled=busy;
  }
  function showConflict(local,remote,fields) {
    const first=!conflict;
    const previous=conflict;
    conflict={version:remote.updated_at,sig:ws.signature(local),remote,local,fields};
    showInlineMessage('account','','info');
    const revised = previous && (previous.version!==conflict.version || previous.sig!==conflict.sig ||
      ws.signature(previous.remote.workspace_data)!==ws.signature(remote.workspace_data) || previous.fields.join()!==fields.join());
    if (previous && !revised) conflict=previous;
    status('conflict',revised ? '有新修改，请重新核对后选择。' : '');
    if (first && ac('af1AccountModal').classList.contains('hidden')) showToast('两端存档不同，请在账户中心选择要保留的版本');
    return false;
  }

  async function synchronize(opts) {
    if (!ws.owner || !ws.canWrite()) return false;
    const {silent,force,nick,choice,leaving} = opts;
    if (isOffline()) {
      status('offline');
      return false;
    }
    if (choice && !conflict) return false;
    if (choice && opts.comparison!==conflict) {
      status('conflict','版本已更新，请重新选择。');
      return false;
    }
    try {
      const initial = ws.current();
      if (window.AF1Game?.inRace() && choice) {
        showInlineMessage('account','请在完赛后切换存档','info');
        return false;
      }
      if (!force) {
        if (conflict || Date.now()<retryAt) return false;
        if (initial.base && same(initial.data,initial.base.workspace_data)) {
          if (observed && !failures && observed.updated_at===initial.base.updated_at) status('synced');
          return true;
        }
      }
      busy=true;
      status('syncing');
      const s = await ensureValidCloudToken();
      if (!s || s.user.id !== ws.owner) throw Error('请重新验证当前账号');
      for (let n = 0; n < 3; n++) {
        const {profile:remote} = await sbFetchRemoteProfile(s);
        if (!remote) throw Error('云端未返回原存档，已暂停写入');
        lastRead = Date.now();
        observed=remote;
        const record = ws.current();
        if (record.base) checked(record.base,s);
        const local = record.data;
        const confirmed = choice && conflict?.version === remote.updated_at && same(remote.workspace_data,conflict.remote.workspace_data) && conflict.sig === ws.signature(local);
        const {result,conflicts} = reconcile(record,remote,confirmed ? choice : null,conflict?.fields);
        if (conflicts.length && !confirmed) return showConflict(local,remote,conflicts);
        const changed = !same(result,local);
        if (changed && silent && !opts.logout && document.activeElement?.matches('input,textarea,[contenteditable=true]')) {
          status('pending','输入完成后可载入云端更新');
          return false;
        }
        if (changed && !opts.logout && window.AF1Game?.inRace()) {
          status('pending','完赛后载入云端变化');
          return false;
        }
        if (confirmed && conflicts.length) {
          localStorage.setItem('af1_recovery_v2:'+ws.owner,JSON.stringify({local,remote:remote.workspace_data}));
        }
        if (nick != null && record.base && (record.base.nickname || '') !== (remote.nickname || '') && nick !== remote.nickname) {
          throw Error('另一设备已更新昵称，请重新打开账户中心再修改');
        }
        const name = nick ?? remote.nickname ?? '';
        let saved = remote;
        if (!same(result,remote.workspace_data) || name !== (remote.nickname || '')) {
          saved = await submit(s,remote,result,name,leaving);
          if (!saved) continue;
        }
        const latest = ws.current();
        if (latest.base?.updated_at !== record.base?.updated_at) continue;
        if (!same(latest.data,local)) {
          // An edit arrived during the request. Never replace it with the response.
          if (!changed) ws.write(ws.owner,{base:saved,data:latest.data});
          continue;
        }
        const next = {base:saved,data:changed ? saved.workspace_data : latest.data};
        if (JSON.stringify(next) !== JSON.stringify(latest)) ws.write(ws.owner,next);
        conflict = null;
        observed=saved;
        failures = retryAt = 0;
        status('synced');
        showInlineMessage('account','','info');
        if (!silent && !changed && nick==null) showToast(choice ? '所选存档已同步' : '同步完成');
        renderHeaderButton();
        if (opts.logout) return true;
        if (changed) {
          showToast('已载入云端更新');
          refreshPage();
        } else if (!ac('af1AccountModal').classList.contains('hidden')) renderAccountStats(getCurrentUser());
        return true;
      }
      throw Error('存档仍在更新，稍后将自动重试');
    } catch (e) {
      retryAt = Date.now() + Math.min(120000,3000 * 2 ** Math.min(6,failures++));
      const disconnected=isOffline() || e instanceof TypeError && /fetch|network|load failed/i.test(e.message);
      status(disconnected ? 'offline':'pending',disconnected?'已断开连接，保留本机进度':'同步未完成，本机进度已保留');
      if (failures===1 && !disconnected) showToast('同步暂未完成，已保留本机进度');
      if (!disconnected) showInlineMessage('account',translateSupabaseError(e.message)+'。可重试或重新验证邮箱','error');
      return false;
    } finally {
      if (busy) { busy=false; renderSync(); }
    }
  }
  function syncCloudNow(silent,force,extra = {}) {
    return serial(() => synchronize({silent,force,...extra}));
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
      showInlineMessage('auth', translateSupabaseError(errCode + ' ' + errDesc) + '（如使用 Outlook 等邮箱，链接可能被安全扫描提前消费，可重新发送或改用数字验证码）', 'error');
      return false;
    }
    if (!rawHash.includes('access_token=')) return false;
    const params = new URLSearchParams(rawHash.replace(/^#/, ''));
    const accessToken = params.get('access_token');
    const refreshToken = params.get('refresh_token') || '';
    const expiresIn = Number(params.get('expires_in') || 3600);
    if (!accessToken) return false;

    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (e) {}

    try {
      const userObj = await sbAuthFetch('/auth/v1/user', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      if (userObj && userObj.id) {
        return await finalizeCloudLogin({
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: expiresIn,
          user: userObj
        });
      }
    } catch (e) {
      showToast('链接验证未完成，请重新发送登录邮件');
    }
    return false;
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
    if (!ws.canWrite()) return null;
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
    return '账户';
  }

  // ==================== UI 渲染与交互 ====================

  function injectStyles() {
    if (document.getElementById('af1AuthStyles')) return;
    const style = document.createElement('style');
    style.id = 'af1AuthStyles';
    style.textContent = `
      #af1AccountModal > div, #af1AuthModal > div {
        max-height: calc(100vh - 32px);
        max-height: calc(100dvh - 32px);
        overflow-y: auto;
        overscroll-behavior: contain;
      }
      #af1AccountModal input { min-width: 0; }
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
      #af1AuthModal button, #af1AccountModal button {
        transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.18s ease, background-color 0.16s ease, border-color 0.16s ease;
      }
      #af1AuthModal button:hover:not(:disabled), #af1AccountModal button:hover:not(:disabled) {
        transform: translateY(-1.5px);
        box-shadow: 0 6px 14px rgba(15, 23, 42, 0.08);
      }
      #af1AuthModal button:active:not(:disabled), #af1AccountModal button:active:not(:disabled) {
        transform: translateY(0px) scale(0.985);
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
      <!-- 登录弹窗（纯邮箱云端账户） -->
      <div id="af1AuthModal" class="hidden fixed inset-0 z-[105] af1-auth-backdrop flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="af1AuthModalTitle">
        <div class="w-full max-w-[420px] bg-white rounded-[24px] border border-[#E5E7EB] shadow-[0_24px_64px_rgba(0,0,0,0.2)] overflow-hidden">
          <div class="af1-login-head"><b>AF1　空中方程式</b><button id="af1AuthCloseBtn" type="button" class="w-8 h-8 rounded-full bg-[#F3F4F6]" aria-label="关闭登录窗">✕</button></div>
          <div class="af1-login-hero">
            <div><h2 id="af1AuthModalTitle">登录 AF1 账户</h2><p>电脑与手机共用一份云档</p></div>
            <img src="./game-assets/ax07-v2/arctic/cards/full3.webp" width="160" height="115" alt="AX-07R 游隼">
          </div>
          <div class="px-6 py-5 space-y-4">
            <!-- 邮箱登录模式切换：默认先邮箱验证（免密登录），设置密码后可用密码登录 -->
            <div id="af1EmailModeBar" class="flex items-center gap-6 border-b border-[#E5E7EB]">
              <button type="button" data-email-mode="otp" class="af1-auth-mode-btn is-active pb-2 text-xs sm:text-sm font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">免密登录</button>
              <button type="button" data-email-mode="signin" class="af1-auth-mode-btn pb-2 text-xs sm:text-sm font-bold text-[#6E6E73] border-b-2 border-transparent transition-colors">密码登录</button>
            </div>

            <form id="af1AuthForm" class="space-y-3.5" novalidate>
              <div>
                <label id="af1AuthAccountLabel" for="af1AuthAccountInput" class="block text-xs font-bold text-[#1D1D1F] mb-1.5">邮箱地址</label>
                <input id="af1AuthAccountInput" type="email" autocomplete="username" placeholder="请输入邮箱地址" class="af1-auth-input w-full h-11 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F]" />
              </div>

              <!-- 密码输入 -->
              <div id="af1AuthPwdGroup">
                <label for="af1AuthPwdInput" class="block text-xs font-bold text-[#1D1D1F] mb-1.5">账户密码</label>
                <input id="af1AuthPwdInput" type="password" autocomplete="current-password" placeholder="请输入登录密码" class="af1-auth-input w-full h-11 px-3.5 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB] text-sm font-medium text-[#1D1D1F]" />
              </div>

              <!-- 验证码输入 -->
              <div id="af1AuthCodeGroup" class="hidden">
                <button id="af1SendCodeBtn" type="button">发送登录邮件</button>
                <button id="af1OtpToggle" type="button" aria-expanded="false" aria-controls="af1OtpBox">邮件里有数字验证码？</button>
                <div id="af1OtpBox" hidden><input id="af1AuthCodeInput" aria-label="邮件验证码" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="请输入邮件中的数字验证码" class="af1-auth-input h-11 px-3 rounded-xl bg-[#FBFBFD] border border-[#E5E7EB]"></div>
              </div>

              <div id="af1AuthErrorMsg" class="hidden"></div>

              <button id="af1AuthSubmitBtn" type="submit" class="w-full h-11 rounded-xl bg-[#1D1D1F] hover:bg-[#333336] text-white text-sm font-extrabold tracking-wide transition-colors">登录云端账户</button>
            </form>

            <div id="af1AuthFooterNote">首次登录将自动注册。请在当前浏览器中打开邮件里的确认链接。</div>
          </div>
        </div>
      </div>

      <!-- 个人中心弹窗 -->
      <div id="af1AccountModal" class="hidden fixed inset-0 af1-auth-backdrop" role="dialog" aria-modal="true" aria-labelledby="af1AccountModalTitle">
        <div class="ac-sheet">
          <header class="ac-heading">
            <span id="acLogo" aria-hidden="true">AF1</span><h2 id="af1AccountModalTitle">账户中心</h2>
            <button id="af1AccountCloseBtn" type="button" aria-label="关闭账户中心">${icon('close')}</button>
          </header>
          <div class="ac-body">
            <div class="ac-user">
              <div id="af1AccountAvatar">${icon('pilot')}</div>
              <div class="ac-name"><strong id="acName"></strong><span id="af1AccountMeta"></span></div>
              <span id="af1StorageModeBadge" role="status" aria-live="polite" aria-atomic="true"></span>
            </div>
            <div id="acMain">
              <section id="acGarage" aria-label="本机比赛进度">
                <div class="ac-hero">
                  <div class="ac-copy"><span id="acBalanceTitle">游戏币</span>
                    <strong id="acBalance"></strong><div id="acLivery"></div>
                  </div>
                  <img id="acPlane" alt="" width="212" height="124">
                </div>
                <div class="ac-score">
                  <div><b id="af1StatGame"></b>赛季积分</div>
                  <div><b id="acRaces"></b>完赛站数</div>
                  <div><b id="acWins"></b>分站冠军</div>
                </div>
              </section>
              <div class="ac-sync-info"><span id="af1StorageDescText"></span><time id="af1LastSyncedText"></time></div>
              <div class="ac-counts">
                <span>${icon('star')}收藏资讯 <b id="af1StatBookmarks"></b></span>
                <span>${icon('flag')}赛事订阅 <b id="af1StatEvents"></b></span>
                <span>${icon('compare')}商城对比 <b id="af1StatCompares"></b></span>
              </div>
            </div>
            <section id="af1Conflict" hidden aria-labelledby="acConflictTitle">
              <h3 id="acConflictTitle">请选择要保留的版本</h3>
              <p id="acConflictHelp" role="alert"></p>
              <div class="ac-choices">
                <div><h4>${icon('device')}本机</h4><div id="acLocalData"></div>
                  <button type="button" id="af1KeepLocal">保留本机</button></div>
                <div><h4>${icon('cloud')}云端</h4><div id="acRemoteData"></div>
                  <button type="button" id="af1KeepCloud">保留云端</button></div>
              </div>
              <p id="acChoiceInfo" role="status"></p>
            </section>
            <div id="af1AccountStatusMsg" class="hidden" role="status"></div>
            <div class="ac-tools">
              <details id="acSettings">
                <summary>${icon('person')}账号设置${icon('down')}</summary>
                <div class="ac-settings">
                  <label for="af1NicknameInput">飞手昵称</label>
                  <div class="ac-row"><input id="af1NicknameInput" maxlength="16" placeholder="设置昵称，最多 16 个字"><button id="af1SaveNicknameBtn" type="button">保存昵称</button></div>
                  <div id="af1SetPwdRow">
                    <label for="af1NewPwdInput">登录密码</label>
                    <div class="ac-row"><input id="af1NewPwdInput" type="password" autocomplete="new-password" minlength="6" maxlength="64" placeholder="新密码，至少 6 位"><button id="af1SetPwdBtn" type="button">设置密码</button></div>
                  </div>
                  <button id="af1Reauth" type="button">重新验证当前邮箱</button>
                </div>
              </details>
              <details id="acBackup">
                <summary>${icon('folder')}存档备份与迁移${icon('down')}</summary>
                <div class="ac-row ac-backup">
                  <button id="af1ExportBackupBtn" type="button">${icon('download')}导出本机备份</button>
                  <button id="af1ImportBackupBtn" type="button">${icon('upload')}导入存档</button>
                  <input id="af1ImportFileInput" type="file" accept=".json,application/json" hidden>
                </div>
              </details>
              <button type="button" id="acConflictBackup" hidden>${icon('download')}先导出本机备份</button>
            </div>
            <footer class="ac-footer"><button id="af1LogoutBtn" type="button">退出登录</button><button id="af1SyncNowBtn" type="button"></button></footer>
          </div>
        </div>
      </div>

    `;
    document.body.appendChild(wrapper);
    const logo=document.querySelector('#brandHomeBtn .af1-logo-hero');
    if (logo) ac('acLogo').replaceChildren(logo.cloneNode(true));
  }

  function renderHeaderButton() {
    const btn = ac('af1AuthBtn'), label=ac('af1AuthBtnLabel');
    if (!btn || !label) return;
    const user=getCurrentUser();
    if (user) {
      btn.dataset.shortName=shortDisplayLabel(user);
      label.textContent=btn.dataset.shortName;
      btn.title='账户中心';
      renderSync();
    } else {
      label.textContent='登录';
      delete btn.dataset.acState;
      btn.removeAttribute('aria-label');
      btn.title='登录或注册 AF1 账户';
      ac('af1AuthBtnDot')?.classList.add('hidden');
    }
  }

  function renderAccountStats(user,reset=false) {
    if (!user) return;
    ac('acName').textContent=user.nickname?.trim() || 'AF1 飞手';
    ac('af1AccountMeta').textContent=user.maskedAccount;
    const nick=ac('af1NicknameInput');
    if (reset || nick.value===nick.defaultValue) {
      nick.defaultValue=user.nickname||'';
      nick.value=nick.defaultValue;
    }
    ac('af1SetPwdRow').hidden=user.storageMode!=='cloud';
    ac('af1Reauth').hidden=user.storageMode!=='cloud';
    renderSync();
  }


  function updateFormLayout() {
    const pwdGroup = document.getElementById('af1AuthPwdGroup');
    const pwdInput = document.getElementById('af1AuthPwdInput');
    const codeGroup = document.getElementById('af1AuthCodeGroup');
    const sendBtn = document.getElementById('af1SendCodeBtn');
    const submitBtn = document.getElementById('af1AuthSubmitBtn');

    showInlineMessage('auth', '', 'error');

    document.querySelectorAll('[data-email-mode]').forEach(el => {
      el.classList.toggle('is-active', el.getAttribute('data-email-mode') === UI_STATE.emailMode);
    });

    const otpBox = document.getElementById('af1OtpBox');
    const toggle = document.getElementById('af1OtpToggle');
    const showingCode = UI_STATE.emailMode === 'otp' && !otpBox.hidden;
    submitBtn.hidden = UI_STATE.emailMode === 'otp' && !showingCode;
    toggle.setAttribute('aria-expanded',String(showingCode));
    toggle.textContent = showingCode ? '使用邮件中的登录链接' : '邮件里有数字验证码？';
    toggle.onclick = () => { otpBox.hidden = !otpBox.hidden; updateFormLayout(); };
    if (UI_STATE.emailMode === 'signin') {
      if (pwdGroup) pwdGroup.classList.remove('hidden');
      if (codeGroup) codeGroup.classList.add('hidden');
      if (pwdInput) pwdInput.placeholder = '请输入已设置的登录密码';
      if (submitBtn) submitBtn.textContent = '登录云端账户';
    } else {
      if (pwdGroup) pwdGroup.classList.add('hidden');
      if (codeGroup) codeGroup.classList.remove('hidden');
      if (sendBtn && UI_STATE.countdown <= 0) sendBtn.textContent = '发送登录邮件';
      if (submitBtn) submitBtn.textContent = '验证并登录';
    }
  }

  function openAuthModal() {
    buildModals();
    UI_STATE.emailMode = 'otp';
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
    const user=getCurrentUser();
    if (!user) { openAuthModal(); return; }
    const modal=ac('af1AccountModal');
    modal.classList.remove('hidden');
    const sheet=modal.querySelector('.ac-sheet');
    sheet.scrollTop=0;
    ac('acBackup').open=false;
    ac('acSettings').open=false;
    if (!failures) showInlineMessage('account','','info');
    renderAccountStats(user,true);
    ac('af1AccountCloseBtn').focus({preventScroll:true});
    if (user.storageMode==='cloud') syncCloudNow(true,true);
    else syncLocalSnapshot(true);
  }
  function closeAccountModal() {
    const modal=ac('af1AccountModal');
    if (!modal || modal.classList.contains('hidden')) return;
    ac('af1NewPwdInput').value='';
    modal.classList.add('hidden');
    ac('af1AuthBtn')?.focus({preventScroll:true});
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
      showInlineMessage('auth', '登录邮件已发送！请前往邮箱点击登录链接，或输入邮件中的数字验证码。', 'success');
      startCountdown('重新发送邮件');
    } catch (e) {
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = '发送登录邮件';
      }
      showInlineMessage('auth', e.message, 'error');
    }
  }

  async function handleAuthSubmit(evt) {
    evt.preventDefault();
    if (UI_STATE.emailMode==='otp' && document.getElementById('af1OtpBox').hidden) {
      document.getElementById('af1SendCodeBtn').click();
      return;
    }
    const raw = (document.getElementById('af1AuthAccountInput') || {}).value || '';
    const submitBtn = document.getElementById('af1AuthSubmitBtn');
    const origBtnText = submitBtn ? submitBtn.textContent : '';

    const setBusy = busy => {
      if (!submitBtn) return;
      submitBtn.disabled = busy;
      submitBtn.textContent = busy ? '处理中...' : origBtnText;
      submitBtn.classList.toggle('opacity-70', busy);
    };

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
        await finalizeCloudLogin(data);
      } catch (e) {
        showInlineMessage('auth', e.message, 'error');
      } finally {
        setBusy(false);
      }
      return;
    }

    // 邮箱免密 OTP 验证码校验
    const token = ((document.getElementById('af1AuthCodeInput') || {}).value || '').trim();
    if (!token) {
      showInlineMessage('auth', '请先点击「发送登录邮件」，可填写邮件内数字验证码或直接点击邮件中的登录链接', 'info');
      return;
    }
    setBusy(true);
    try {
      const data = await sbAuthFetch('/auth/v1/verify', {
        method: 'POST',
        body: JSON.stringify({ email, token, type: 'email' })
      });
      if (data && data.access_token && data.user) {
        await finalizeCloudLogin(data);
      } else {
        showInlineMessage('auth', '验证成功，请重新登录', 'success');
      }
    } catch (e) {
      showInlineMessage('auth', e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveNickname() {
    const user = getCurrentUser();
    if (!user) return;
    const nick = ((document.getElementById('af1NicknameInput') || {}).value || '').trim().slice(0, 16);

    if (user.storageMode === 'cloud') {
      try {
        if (!await syncCloudNow(false,true,{nick}) || !ws.canWrite()) return;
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

  async function handleSetPassword() {
    const user = getCurrentUser();
    if (!user || user.storageMode !== 'cloud') return;
    const pwdInput = document.getElementById('af1NewPwdInput');
    const btn = document.getElementById('af1SetPwdBtn');
    const pwd = (pwdInput && pwdInput.value) ? pwdInput.value : '';
    if (pwd.length < 6) {
      showInlineMessage('account', '密码长度至少需要 6 位', 'error');
      return;
    }
    const s = await ensureValidCloudToken().catch(() => null);
    if (!s) {
      showInlineMessage('account', '登录状态已失效，请重新登录', 'error');
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = '保存中...';
    }
    try {
      await sbAuthFetch('/auth/v1/user', {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + s.access_token },
        body: JSON.stringify({ password: pwd })
      });
      if (pwdInput) pwdInput.value = '';
      showInlineMessage('account', '登录密码已设置成功，下次可直接使用「密码登录」', 'success');
    } catch (e) {
      showInlineMessage('account', e.message || '设置密码失败，请稍后重试', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '设置密码';
      }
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
      try {
        const data = validate(parsed.data);
        if (!ws.keys.some(k => k in data)) throw Error('没有可导入的存档');
        if (window.AF1Game?.inRace()) throw Error('请在完赛后导入');
        if (!window.confirm('导入会替换本机当前进度，确定继续吗？')) return;
        if (user.storageMode === 'cloud') {
          const record = ws.current();
          localStorage.setItem('af1_recovery_v2:'+ws.owner,JSON.stringify(record));
          ws.write(ws.owner,{...record,data:select(data,ws.keys)});
        } else {
          ws.setBatch(Object.fromEntries(ws.keys.map(k => [k,data[k] ?? null])));
          syncLocalSnapshot(true);
        }
        ws.freeze();
      } catch (e) {
        showInlineMessage('account',e.message,'error');
        return;
      }
      showToast('存档导入成功，正在刷新页面...');
      setTimeout(() => location.reload(), 450);
    };
    reader.readAsText(file, 'utf-8');
    evt.target.value = '';
  }

  function handleLogout() {
    window.AF1Game?.checkpointRace();
    return serial(async () => {
      const user = getCurrentUser();
      if (!user) return false;
      if (user.storageMode === 'cloud') {
        if (!await synchronize({silent:true,force:true,logout:true}) || !ws.canWrite()) {
          showInlineMessage('account','同步未完成，已暂停退出。请核对进度、恢复网络或重新验证邮箱。','error');
          return false;
        }
        const s = getCloudSession();
        if (!s || s.user.id !== ws.owner) return false;
        ws.freeze();
        saveCloudSession(null);
        localStorage.removeItem('af1_workspace_v2:'+ws.owner);
        // Revoke only this device. Never sign out another active device.
        sbAuthFetch('/auth/v1/logout?scope=local',{
          method:'POST',keepalive:true,headers:{Authorization:'Bearer '+s.access_token}
        }).catch(() => {});
      } else {
        if (!syncLocalSnapshot(true)) return false;
        localStorage.removeItem(LOCAL_SESSION_KEY);
      }
      refreshPage();
      return true;
    });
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
      const target = evt.target?.closest?.('button') || evt.target;
      if (!target) return;

      if (target.id === 'af1AuthCloseBtn' || target.id === 'af1AuthModal') {
        closeAuthModal();
        return;
      }
      if (target.id === 'af1AccountCloseBtn' || target.id === 'af1AccountModal') {
        closeAccountModal();
        return;
      }
      const emBtn = target.closest('[data-email-mode]');
      if (emBtn) {
        UI_STATE.emailMode = emBtn.getAttribute('data-email-mode');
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
      if (target.id === 'af1SetPwdBtn') {
        handleSetPassword();
        return;
      }
      if (target.id === 'af1SyncNowBtn') {
        const u = getCurrentUser();
        if (u && u.storageMode === 'cloud') {
          syncCloudNow(false, true);
        } else {
          syncLocalSnapshot(false);
        }
        return;
      }
      if (target.id === 'af1ExportBackupBtn' || target.id === 'acConflictBackup') {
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
      if (evt.key === 'Tab' && !ac('af1AccountModal').classList.contains('hidden')) {
        const items = Array.from(ac('af1AccountModal').querySelectorAll('button:not(:disabled), input:not([hidden]), summary')).filter(n=>n.getClientRects().length);
        const first=items[0],last=items[items.length-1];
        if (evt.shiftKey && document.activeElement===first) { evt.preventDefault();last?.focus(); }
        else if (!evt.shiftKey && document.activeElement===last) { evt.preventDefault();first?.focus(); }
      }
      if (evt.key === 'Escape') {
        closeAuthModal();
        closeAccountModal();
      }
    });

    function choose(choice) {
      if (!conflict || busy || isOffline()) return;
      syncCloudNow(false,true,{choice,comparison:conflict});
    }
    ac('af1KeepCloud').onclick=()=>choose('cloud');
    ac('af1KeepLocal').onclick=()=>choose('local');
    for (const name of ['acSettings','acBackup']) {
      ac(name).addEventListener('toggle',()=>{
        if (ac(name).open) {
          ac(name==='acSettings'?'acBackup':'acSettings').open=false;
          ac(name).scrollIntoView({block:'nearest'});
        }
      });
    }
    document.getElementById('af1Reauth').onclick = () => {
      closeAccountModal();
      openAuthModal();
      document.getElementById('af1AuthAccountInput').value = getCloudSession()?.user?.email || '';
    };
    let dirtyTimer, focusTimer;
    function flush() {
      if (!ws.canWrite()) return;
      clearTimeout(dirtyTimer);
      window.AF1Game?.checkpointRace();
      if (ws.owner) syncCloudNow(true,false,{leaving:true});
      else if (getLocalSession()) syncLocalSnapshot(true);
    }
    function resume() {
      if (!ws.canWrite() || !ws.owner || document.hidden) return;
      if (isOffline()) { status('offline'); return; }
      if (phase==='offline') status('syncing');
      clearTimeout(focusTimer);
      focusTimer = setTimeout(() => syncCloudNow(true,true),350);
    }
    window.addEventListener('af1-workspace-change',() => {
      if (conflict) renderSync();
      else if (isOffline()) status('offline');
      else if (!failures) status('syncing','已保存到本机，准备上传…');
      clearTimeout(dirtyTimer);
      dirtyTimer = setTimeout(() => syncCloudNow(true,!!conflict),1600);
    });
    window.addEventListener('pagehide',flush);
    window.addEventListener('offline',()=>{
      clearTimeout(focusTimer);
      if (ws.owner && ws.canWrite()) status('offline');
    });
    window.addEventListener('online',resume);
    window.addEventListener('focus',resume);
    document.addEventListener('visibilitychange',() => document.hidden ? flush() : resume());
    UI_STATE.syncTimer = setInterval(() => {
      if (document.hidden || !ws.canWrite()) return;
      if (ws.owner && !isOffline() && Date.now() >= retryAt && (!conflict || failures)) {
        syncCloudNow(true, !!failures || (Date.now()-lastRead >= 60000 && !window.AF1Game?.inRace()));
      } else if (!ws.owner && getLocalSession()) syncLocalSnapshot(true);
    },12000);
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
      syncCloudNow(true,true);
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
