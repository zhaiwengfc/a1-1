// Load before portal hydration. Keep the last server acknowledgement and the
// editable copy together, so a reload can distinguish offline edits from old data.
(() => {
  'use strict';
  const sessionKey = 'af1_cloud_session_v1';
  const game = 'af1_game_save_v1';
  const slots = 'af1_mall_compare_slots', ids = 'af1_mall_compare_ids';
  const keys = ['a1_portal_bookmarks', ids, slots, 'af1_mall_pkg_map_v1',
    'af1_read_notifications_v1', 'af1_reading_dock_v1', 'af1_subscribed_events_v1',
    'af1_global_search_history_v1', game];
  const legacy = ['af1_game_state_v3', 'af1_game_state_v2', game + '_pre184'];
  const parse = raw => raw ? JSON.parse(raw) : null;
  const ownerNow = () => {
    const s = parse(localStorage.getItem(sessionKey));
    if (s && (!s.access_token || !s.user?.id)) throw Error('登录记录不完整');
    return s?.user.id || '';
  };
  const key = id => 'af1_workspace_v2:' + id;
  const read = id => parse(localStorage.getItem(key(id)));
  const rawData = () => Object.fromEntries(keys.map(k => [k,localStorage.getItem(k)]).filter(([,v]) => v !== null));
  let owner = '', frozen = false, fault = false;
  const warn = msg => {
    if (!document.body) return document.addEventListener('DOMContentLoaded', () => warn(msg), {once:true});
    let el = document.getElementById('af1WorkspaceWarning');
    if (!el) {
      el = document.createElement('button');
      el.id = 'af1WorkspaceWarning';
      el.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:99999;background:#242528;color:white;padding:12px 20px;border-radius:22px;max-width:92vw;width:max-content;font-size:13px';
      el.onclick = () => location.reload();
      document.body.append(el);
    }
    el.textContent = msg;
  };
  function fail() {
    fault = true;
    warn('本机存储异常，已暂停同步。请检查空间后点此刷新');
  }
  try {
    owner = ownerNow();
    if (window.name.startsWith('AF1_GAME_SAVE_V1:')) window.name = '';
    // v184 used one shared workspace. Never infer ownership from a balance.
    if (owner) {
      let record = read(owner);
      if (!record) {
        const cache = parse(localStorage.getItem('af1_cloud_profile_v1'));
        if (cache?.user_id && cache.user_id !== owner) throw Error('本机记录与登录账号不同');
        const base = cache?.user_id === owner ? cache : null;
        record = {base, data:rawData(), migrated:true, restoringGuest:true};
        const backup = localStorage.getItem(game+'_pre184');
        if (backup) localStorage.setItem(key(owner)+':backup',backup);
        localStorage.setItem(key(owner), JSON.stringify(record));
      }
      if (record.base && record.base.user_id !== owner) throw Error('存档账号不匹配');
      // Allow a quota error or tab closure halfway through migration to be retried.
      if (record.restoringGuest) {
        const guest = parse(localStorage.getItem('af1_auth_guest_backup_v1')) || {};
        for (const k of keys.concat(legacy)) {
          if (typeof guest[k] === 'string') localStorage.setItem(k,guest[k]);
          else localStorage.removeItem(k);
        }
        delete record.restoringGuest;
        localStorage.setItem(key(owner),JSON.stringify(record));
      }
    }
    localStorage.removeItem('af1_cloud_profile_v1');
    localStorage.removeItem('af1_auth_guest_backup_v1');
  } catch (_) { fail(); }

  function canWrite() {
    if (frozen || fault) return false;
    try { return ownerNow() === owner; } catch (_) { fail(); return false; }
  }
  function current() {
    if (!canWrite()) throw Error('存档暂不可写，请检查本机存储或刷新页面');
    if (!owner) return {data:rawData()};
    const record = read(owner);
    if (!record?.data) throw Error('缺少本机存档，请重新登录');
    return record;
  }
  const fingerprint = data => JSON.stringify(keys.map(k => data[k]));
  let seen;
  function write(id, record) {
    if (!canWrite()) throw Error('页面已切换，请刷新后重试');
    try {
      localStorage.setItem(key(id), JSON.stringify(record));
      if (id === owner) seen = fingerprint(record.data);
    }
    catch (e) { fail(); throw e; }
  }
  function setBatch(changes) {
    if (!canWrite()) return false;
    const record = current();
    if (owner && fingerprint(record.data) !== seen) { stale(); return false; }
    let changed=false;
    for (const [k,v] of Object.entries(changes)) {
      if ((record.data[k] ?? null) === (v ?? null)) continue;
      changed=true;
      if (!owner) {
        if (v == null) localStorage.removeItem(k);
        else localStorage.setItem(k,v);
      }
      if (v == null) delete record.data[k];
      else record.data[k] = v;
    }
    if (owner && changed) {
      write(owner, record);
      window.dispatchEvent(new Event('af1-workspace-change'));
    }
    return true;
  }
  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k,canonical(value[k])]));
  }
  const signature = data => JSON.stringify(keys.map(k => {
    const value = parse(data[k]);
    if (k === game && value) delete value.savedAt;
    return canonical(value);
  }));
  function stale() {
    frozen = true;
    warn('另一标签页已切换账号或更新进度。此页已暂停保存，点此刷新');
  }
  if (canWrite() && owner) {
    try { seen = fingerprint(current().data); } catch (_) { fail(); }
  }
  function verifyTab() {
    if (frozen || fault) return;
    if (!canWrite()) return stale();
    try {
      if (owner && fingerprint(current().data) !== seen) stale();
    } catch (_) { fail(); }
  }
  window.addEventListener('storage', verifyTab);
  window.addEventListener('pageshow', e => { if (e.persisted) verifyTab(); });
  window.AF1Workspace = {
    owner, keys, ids, slots, game, signature, current, read, write, canWrite,
    freeze() { frozen = true; },
    getItem(k) {
      if (!canWrite()) return null;
      if (!owner) return localStorage.getItem(k);
      if (legacy.includes(k)) return k.endsWith('_pre184') ? localStorage.getItem(key(owner)+':backup') : null;
      return current().data[k] ?? null;
    },
    setBatch,
    setItem(k,v) {
      if (!canWrite()) return false;
      if (owner && k === game + '_pre184') { localStorage.setItem(key(owner)+':backup',v); return true; }
      return setBatch({[k]:v});
    },
    removeItem(k) {
      if (owner && k === game + '_pre184') localStorage.removeItem(key(owner)+':backup');
      else this.setItem(k,null);
    }
  };
})();
