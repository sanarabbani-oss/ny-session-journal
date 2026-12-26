/* NY Session Journal — connection to your own Supabase project: sign-in, records, files, live sync.
   Everything you save is written to the "records" table; images and certificates go to the private "files" bucket.
   Row-level security in schema.sql means only your signed-in account can read or change them. */
(function () {
  'use strict';
  const KINDS = ['trades', 'accounts', 'days', 'payouts', 'certs'];
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let sb = null, uid = null, email = '';

  /* ---------- Config: read forgivingly, and say exactly what is wrong ---------- */
  function readConfig() {
    const c = window.TJ_CONFIG;
    if (!c) return { bad: 'config.js could not be read. Usually a quote mark or comma is missing. Open it on GitHub and compare it with the example in the setup guide.' };
    let url = String(c.supabaseUrl || '').trim(), key = String(c.supabaseAnonKey || '').trim();
    if (/YOUR-/.test(url + key) || !url || !key) return { bad: 'Add your Supabase Project URL and publishable key to config.js on GitHub, then wait a minute and reload.' };
    if (key.startsWith('sb_secret_')) return { bad: 'config.js holds your SECRET key. Anyone can read this file. Delete that key in Supabase (Settings → API Keys), then put the publishable key (sb_publishable_…) here instead.' };
    const dash = /supabase\.com\/dashboard\/project\/([a-z0-9]{15,})/i.exec(url);
    if (dash) url = `https://${dash[1]}.supabase.co`;
    else if (/^[a-z0-9]{15,}$/i.test(url)) url = `https://${url}.supabase.co`;
    url = url.replace(/\/(rest|auth)\/v1\/?$/, '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+$/.test(url)) return { bad: 'The Project URL in config.js should look like https://abcdefghijkl.supabase.co' };
    return { url, key };
  }

  // Plain-language reasons for the errors a new setup can hit
  function explain(e) {
    const code = e && (e.code || e.status || e.statusCode), msg = String(e && (e.message || e.error) || e || 'unknown error');
    if (code === 'PGRST205' || code === '42P01' || /could not find the table|does not exist/i.test(msg)) return 'The database table is missing. In Supabase, open SQL Editor, paste all of schema.sql and click Run. Then reload.';
    if (code === '42501' || /permission denied/i.test(msg)) return 'The database refused access. Run schema.sql again in the Supabase SQL Editor (it is safe to repeat), then reload.';
    if (/bucket not found/i.test(msg)) return 'The file storage is missing. Run schema.sql again in the Supabase SQL Editor, then reload.';
    if (/invalid api key|no api key/i.test(msg)) return 'Supabase rejected the key in config.js. Copy the publishable key again from Settings → API Keys.';
    if (/fetch|network|load failed/i.test(msg)) return 'No connection to your database. Check your internet. If that is fine, open Supabase and check the project is not paused.';
    return msg;
  }

  /* ---------- Sign-in screen ---------- */
  function screen(html) { let a = document.getElementById('auth'); if (!a) { a = document.createElement('div'); a.id = 'auth'; document.body.appendChild(a); } a.innerHTML = html; return a; }
  const closeScreen = () => { const a = document.getElementById('auth'); if (a) a.remove(); };
  const MODES = {
    in: { t: 'Sign in to your journal', b: 'Sign in', pw: 'current-password' },
    up: { t: 'Create your account', b: 'Create account', pw: 'new-password', n: 'Do this once. Afterwards, turn off new sign-ups in Supabase so nobody else can register.' },
    forgot: { t: 'Reset your password', b: 'Send reset link', n: 'We will email you a link to set a new password.' },
    reset: { t: 'Choose a new password', b: 'Save password', pw: 'new-password' }
  };
  function signIn(mode, done, note) {
    const m = MODES[mode];
    const a = screen(`<form novalidate><h2>${m.t}</h2>${m.n ? `<p>${m.n}</p>` : ''}
      ${mode !== 'reset' ? `<label>Email<input type="email" name="email" autocomplete="email" required value="${esc(email)}"></label>` : ''}
      ${m.pw ? `<label>Password<input type="password" name="pw" autocomplete="${m.pw}" minlength="8" required></label>` : ''}
      <p class="msg ${note ? 'ok' : ''}" role="alert">${esc(note || '')}</p><button class="btn pri" type="submit">${m.b}</button>
      ${mode === 'reset' ? '' : `<div class="lk">${mode === 'in' ? '<button type="button" class="linkb" data-to="up">First time? Create account</button><button type="button" class="linkb" data-to="forgot">Forgot password?</button>' : '<button type="button" class="linkb" data-to="in">Back to sign in</button>'}</div>`}</form>`);
    const f = a.querySelector('form'), msg = a.querySelector('.msg'), btn = f.querySelector('[type=submit]');
    const say = (t, ok) => { msg.textContent = t; msg.className = 'msg' + (ok ? ' ok' : ''); };
    a.querySelectorAll('[data-to]').forEach(b => { b.onclick = () => { email = f.email ? f.email.value.trim() : email; signIn(b.dataset.to, done); }; });
    f.onsubmit = async ev => {
      ev.preventDefault();
      const em = f.email ? f.email.value.trim() : '', pw = f.pw ? f.pw.value : '';
      if (f.email && !/^\S+@\S+\.\S+$/.test(em)) return say('Enter your email address.');
      if (f.pw && pw.length < (mode === 'in' ? 1 : 8)) return say(mode === 'in' ? 'Enter your password.' : 'Use at least 8 characters.');
      btn.disabled = true; say('');
      const back = location.origin + location.pathname;
      try {
        if (mode === 'in') { const { data, error } = await sb.auth.signInWithPassword({ email: em, password: pw }); if (error) throw error; done(data.session); }
        else if (mode === 'up') { const { data, error } = await sb.auth.signUp({ email: em, password: pw, options: { emailRedirectTo: back } }); if (error) throw error; email = em; if (data.session) done(data.session); else signIn('in', done, 'Almost there: click the link we emailed you, then sign in here.'); }
        else if (mode === 'forgot') { const { error } = await sb.auth.resetPasswordForEmail(em, { redirectTo: back }); if (error) throw error; email = em; signIn('in', done, 'Check your email for the reset link.'); }
        else { const { error } = await sb.auth.updateUser({ password: pw }); if (error) throw error; const { data } = await sb.auth.getSession(); done(data.session); }
      } catch (e) {
        const t = String(e && e.message || e);
        say(/invalid login/i.test(t) ? 'That email and password do not match. This journal has its own login, separate from your other journal.' : /not confirmed/i.test(t) ? 'Confirm your email first: click the link Supabase sent you.' : /signups? not allowed|signup.*disabled/i.test(t) ? 'New sign-ups are switched off for this journal.' : explain(e));
        btn.disabled = false;
      }
    };
    const first = f.querySelector('input'); if (first) first.focus();
  }

  /* ---------- Records ---------- */
  const store = {}, subs = {}, pending = new Map(); let loadedAt = 0, loading = null;
  [...KINDS, 'settings'].forEach(k => { store[k] = new Map(); subs[k] = []; });
  function emit(kind) {
    if (kind === 'settings') { const v = store.settings.get('settings'); subs.settings.forEach(s => s.cb({ exists: !!v, data: () => v })); return; }
    const docs = [...store[kind]].map(([id, d]) => ({ id, data: () => d })); subs[kind].forEach(s => s.cb({ docs }));
  }
  async function loadAll() {
    if (loading) return loading;
    loading = (async () => {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await sb.from('records').select('kind,id,data').order('kind').order('id').range(from, from + 999);
        if (error) throw error; rows.push(...data); if (data.length < 1000) break;
      }
      const next = {}; Object.keys(store).forEach(k => { next[k] = new Map(); });
      rows.forEach(r => { if (next[r.kind]) next[r.kind].set(r.id, r.data); });
      // Anything still being saved wins over what was just read
      for (const p of pending.values()) p.del ? next[p.kind].delete(p.id) : next[p.kind].set(p.id, p.data);
      Object.keys(store).forEach(k => { store[k] = next[k]; emit(k); }); loadedAt = Date.now();
    })().finally(() => { loading = null; });
    return loading;
  }
  // Retries a dropped connection twice; a real refusal is reported straight away
  async function attempt(fn) {
    for (let i = 0; ; i++) {
      let error; try { ({ error } = await fn()); } catch (e) { error = e; }
      if (!error) return;
      if (i < 2 && !error.code && /fetch|network|load failed/i.test(String(error.message))) { await wait(700 * (i + 1)); continue; }
      const e = new Error(explain(error)); e.code = e.message; throw e;
    }
  }
  async function write(kind, id, data, del) {
    const key = kind + '|' + id, had = store[kind].has(id), old = store[kind].get(id), me = { kind, id, data, del };
    pending.set(key, me); del ? store[kind].delete(id) : store[kind].set(id, data);
    try {
      await attempt(() => del ? sb.from('records').delete().eq('user_id', uid).eq('kind', kind).eq('id', id)
        : sb.from('records').upsert({ user_id: uid, kind, id, data, updated_at: new Date().toISOString() }, { onConflict: 'user_id,kind,id' }));
    } catch (e) {
      if (pending.get(key) === me) { pending.delete(key); had ? store[kind].set(id, old) : store[kind].delete(id); emit(kind); }
      throw e;
    }
    if (pending.get(key) === me) pending.delete(key);
  }
  const sub = (kind, cb, err) => { subs[kind].push({ cb, err }); if (loadedAt) setTimeout(() => emit(kind), 0); };
  const db = { doc: path => {
    const last = path.split('/').pop();
    if (last === 'settings') return { onSnapshot: (cb, err) => sub('settings', cb, err), set: v => write('settings', 'settings', v) };
    return { collection: () => ({ onSnapshot: (cb, err) => sub(last, cb, err), doc: id => ({ set: v => write(last, id, v), delete: () => write(last, id, null, true) }) }) };
  } };
  function live() {
    sb.channel('records').on('postgres_changes', { event: '*', schema: 'public', table: 'records' }, p => {
      const r = p.eventType === 'DELETE' ? p.old : p.new;
      if (!r || !store[r.kind] || (r.user_id && r.user_id !== uid) || pending.has(r.kind + '|' + r.id)) return;
      if (p.eventType === 'DELETE') { if (!store[r.kind].delete(r.id)) return; }
      else { if (!r.data) { loadAll().catch(() => {}); return; } if (JSON.stringify(store[r.kind].get(r.id)) === JSON.stringify(r.data)) return; store[r.kind].set(r.id, r.data); }
      emit(r.kind);
    }).subscribe();
    const refresh = () => { if (!document.hidden && Date.now() - loadedAt > 20000) loadAll().catch(() => {}); };
    document.addEventListener('visibilitychange', refresh); addEventListener('online', refresh); addEventListener('focus', refresh);
  }

  /* ---------- Files ---------- */
  const urls = new Map(), want = new Set(); let timer = null;
  const TTL = 6 * 3600, path = id => `${uid}/${id}`, bucket = () => sb.storage.from('files');
  async function sign() {
    timer = null; const ids = [...want].slice(0, 100); ids.forEach(i => want.delete(i)); if (!ids.length) return;
    let ok = false;
    try { const { data, error } = await bucket().createSignedUrls(ids.map(path), TTL); if (error) throw error;
      data.forEach((d, i) => { if (d.signedUrl) { urls.set(ids[i], { url: d.signedUrl, exp: Date.now() + (TTL - 300) * 1000 }); ok = true; } else urls.set(ids[i], { url: '', exp: Date.now() + 60000 }); });
    } catch { ids.forEach(i => urls.set(i, { url: '', exp: Date.now() + 15000 })); }
    if (ok) dispatchEvent(new Event('tj:blobs'));
    if (want.size) timer = setTimeout(sign, 0);
  }
  function blobUrl(id) { const u = urls.get(id); if (u && u.exp > Date.now()) return u.url; want.add(id); if (!timer) timer = setTimeout(sign, 20); return u ? u.url : ''; }
  async function uploadAs(id, blob, type) {
    if (blob.size > 50 * 1048576) { const e = new Error('Too large'); e.code = 'too_large'; throw e; }
    await attempt(() => bucket().upload(path(id), blob, { contentType: type || blob.type || 'application/octet-stream', upsert: true, cacheControl: '31536000' }));
    const url = URL.createObjectURL(blob); urls.set(id, { url, exp: Infinity }); return { id, url };
  }
  const assets = {
    upload: (blob, o) => uploadAs(crypto.randomUUID(), blob, o && o.type), uploadAs,
    delete: async id => { urls.delete(id); const { error } = await bucket().remove([path(id)]); if (error) throw error; },
    fetchBlob: async id => { const { data, error } = await bucket().download(path(id)); if (error) throw error; return data; }
  };
  function save(name, data) { const b = data instanceof Blob ? data : new Blob([data], { type: 'text/plain;charset=utf-8' }), a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }

  /* ---------- Start ---------- */
  const script = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  async function ready() {
    const c = readConfig(), stop = t => { screen(`<div class="box"><h2>Not connected yet</h2><p>${esc(t)}</p><button class="btn" onclick="location.reload()">Reload</button></div>`); return new Promise(() => {}); };
    if (c.bad) return stop(c.bad);
    if (!window.supabase) try { await script('https://unpkg.com/@supabase/supabase-js@2'); } catch { return stop('A needed file could not be downloaded. Check your internet connection or ad blocker, then reload.'); }
    sb = window.supabase.createClient(c.url, c.key);
    const session = await new Promise(async res => {
      let open = false;
      sb.auth.onAuthStateChange((ev, s) => { if (ev === 'PASSWORD_RECOVERY') { open = true; setTimeout(() => signIn('reset', res), 0); } else if (ev === 'SIGNED_OUT' && uid) location.reload(); });
      const { data } = await sb.auth.getSession(); await wait(0);
      if (open) return; if (data && data.session) res(data.session); else signIn('in', res);
    });
    closeScreen(); uid = session.user.id; email = session.user.email || '';
    const api = { db, uid, email, assets, blobUrl, save, signOut: async () => { try { await sb.auth.signOut(); } finally { location.reload(); } } };
    loadAll().then(live).catch(e => Object.values(subs).flat().forEach(s => s.err && s.err({ code: explain(e) })));
    return api;
  }
  window.TJ_BACKEND = { ready };
})();
