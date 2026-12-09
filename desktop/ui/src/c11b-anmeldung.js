
/* ════════════════════════════════════════════════════════════════════
   21b · ANMELDUNG & SPERRE
   Eigener Vollbildschirm (nichts von der App scheint durch) mit einer
   Anmeldekarte: Firma + Kontor-Marke, Benutzername, Passwort, „Angemeldet
   bleiben“, „Passwort vergessen?“, weitere Wege (PIN, Single Sign-On,
   Windows Hello, Handy). Benutzername = vorname.nachname, E-Mail oder
   Personalnummer. Wer noch kein Passwort hat, meldet sich mit der PIN an
   und legt danach eines fest.
   Sperren (F10, Inaktivität) zeigt dieselbe Karte für die angemeldete
   Person – zum schnellen Entsperren mit PIN.
   Browser-Vorschau: Benutzername z. B. lena.moser, jedes Passwort/jede
   PIN außer 0000.
   ════════════════════════════════════════════════════════════════════ */
Object.assign(DEFAULTS, {'auth.pin_login': true, 'auth.merken_tage': 30});
Object.keys(DEFAULTS).forEach(k => { if (!(k in CFG)) CFG[k] = DEFAULTS[k]; });
const LG = {
  get: k => { try { return localStorage.getItem('kontor.login.' + k) || ''; } catch { return ''; } },
  set: (k, v) => { try { if (v) localStorage.setItem('kontor.login.' + k, v); else localStorage.removeItem('kontor.login.' + k); } catch { /* privater Modus */ } },
};
const pinLoginOn = () => CFG['auth.pin_login'] !== false;
const merkenTage = () => Math.max(0, Math.min(365, Math.round(Number(CFG['auth.merken_tage']) || 0)));
/** vorname.nachname – wie der Vorschlag der Datenbank (auth.rs login_slug) */
function lgSlug(first, last) {
  const map = {ä: 'ae', æ: 'ae', ö: 'oe', œ: 'oe', ü: 'ue', ß: 'ss'};
  const fold = s => String(s || '').trim().toLowerCase().replace(/[äæöœüß]/g, c => map[c]).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/ł/g, 'l').replace(/[^a-z0-9]/g, '.');
  return `${fold(first)}.${fold(last)}`.replace(/\.{2,}/g, '.').replace(/^\.|\.$/g, '');
}
/** Benutzername einer Person (Datenbank; Vorschau: aus dem Namen) */
const loginOf = u => AUTH.methods[u?.id]?.login || (DESKTOP && u?.nr ? String(u.nr) : lgSlug(...String(u?.name || '').split(/ (.*)/)));
const lgNorm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
/** Person zum Anmeldenamen (nur für Windows Hello und die Vorschau – die eigentliche Prüfung macht die Datenbank) */
function lgFind(login) {
  const l = lgNorm(login); if (!l) return null;
  const by = STAFF.find(u => lgNorm(loginOf(u)) === l); if (by) return by;
  const hits = STAFF.filter(u => (u.email && lgNorm(u.email) === l) || (u.nr && String(u.nr) === l) || lgNorm(u.name) === l);
  return hits.length === 1 ? hits[0] : null;
}
const MS_LOGO = '<svg class="lg-ms" viewBox="0 0 21 21" aria-hidden="true"><rect x="1" y="1" width="9" height="9" fill="#F25022"/><rect x="11" y="1" width="9" height="9" fill="#7FBA00"/><rect x="1" y="11" width="9" height="9" fill="#00A4EF"/><rect x="11" y="11" width="9" height="9" fill="#FFB900"/></svg>';
const KONTOR_MARK = '<span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4.5v15"/><path d="M18 4.5 10.5 12 18 19.5"/></svg></span>';
const ssoShown = () => ssoReady() || !DESKTOP;
const ssoName = () => CFG['sso.name'] || 'Single Sign-On';

/* ── Prüfung ── */
async function lgVerify({login, secret, art, code}) {
  if (!DESKTOP) {
    await wait(reduced() ? 60 : 420);
    const u = lgFind(login);
    if (!u || !secret || secret === '0000') throw new Error(art === 'pin' ? 'Benutzername oder PIN falsch' : 'Benutzername oder Passwort falsch');
    return {user: u, login: loginOf(u), passwort_fehlt: false, methode: art === 'pin' ? 'PIN' : 'Passwort'};
  }
  const r = await invoke('auth_login', {login, secret, art, code: code || null});
  let u = STAFF.find(s => s.id === r.user.id);
  if (!u) { await loadUsers(); u = STAFF.find(s => s.id === r.user.id); }
  if (!u) throw new Error('Benutzer nicht gefunden');
  return {...r, user: u};
}

/* ── Anmeldung & Sperre ── */
function lock(opts = {}) {
  if (S.locked) return;
  const mode = opts.mode || (S.started ? 'lock' : 'login');
  closePopover(); [...layers].reverse().forEach(l => { if (!l.el.querySelector('.pay')) closeLayer(l.el); });
  S.locked = true;
  // Sperre merken: ein Neustart darf sie nicht über „Angemeldet bleiben“ umgehen
  if (mode === 'lock' && S.user?.id) LG.set('gesperrt', S.user.id);
  const since = clock();
  const st = {
    mode, step: 'form', busy: false, seq: 0, err: opts.err || '', note: '',
    user: mode === 'lock' ? S.user : null,        // Sperre: die angemeldete Person
    other: mode === 'lock' && !!opts.other,       // Sperre: eine andere Person meldet sich an
    art: 'passwort', login: opts.login ?? LG.get('last'), pending: null, stay: false, done: null,
  };
  st.art = mode === 'lock' && !st.other && pinLoginOn() ? 'pin' : 'passwort';
  const el = document.createElement('div'); el.className = 'login' + (opts.token ? ' pending' : ''); el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'lgTitle');
  const sub = [S.store && S.store !== 'ALL' ? storeObj().name : '', CFG['kasse.name']].filter(Boolean).join(' · ');
  el.innerHTML = `<div class="login-card" id="lgCard">
    <header class="login-head"><div class="login-firm"><div class="login-firm-n">${esc(CFG['firma.name'] || 'Kontor')}</div><div class="login-firm-s">${esc(sub)}</div></div><div class="login-brand">${KONTOR_MARK}<span>Kontor</span></div></header>
    <div class="login-body" id="lgBody"></div>
    <footer class="login-foot"><span>© ${new Date().getFullYear()} Kontor · Version ${esc(S.appVersion || '')}</span><button type="button" class="login-link" data-lg="hilfe">Hilfe</button></footer></div>`;
  document.body.appendChild(el);
  if (typeof zpNetLoad === 'function') zpNetLoad();   // Adresse dieses Arbeitsplatzes für das Zugangsprofil
  const body = $('#lgBody', el), $l = s => $(s, el);
  const isLockView = () => st.mode === 'lock' && !st.other;
  const errHTML = () => `<div class="lg-err" id="lgErr" role="alert" ${st.err ? '' : 'hidden'}>${ic('alert', 'i-sm')}<span>${esc(st.err)}</span></div>`;
  const showErr = (msg, focus) => {
    st.err = msg; const b = $l('#lgErr');
    if (b) { b.hidden = !msg; b.lastElementChild.textContent = msg; shakeEl(b); }
    if (focus) { const f = $l(focus); if (f) { f.focus(); f.select?.(); } }
  };
  const setBusy = on => {
    st.busy = on; el.classList.toggle('busy', on);
    const g = $l('#lgGo'); if (g) { g.disabled = on; g.classList.toggle('loading', on); }
  };
  const pwField = (id, label, ac, extra = '') => `<label class="field"><span>${label}</span><span class="lg-pw"><input class="input lg-in" id="${id}" type="password" autocomplete="${ac}" spellcheck="false" ${extra}><button type="button" class="lg-eye" data-lg="eye" data-for="${id}" aria-label="Passwort anzeigen" aria-pressed="false">${ic('eye')}</button></span></label>`;
  const altButtons = () => {
    const b = [];
    if (st.art === 'passwort' && pinLoginOn()) b.push(['pin', 'dialpad', 'PIN']);
    if (st.art === 'pin') b.push(['pw', 'lock', 'Passwort']);
    const helloUser = isLockView() ? st.user : null;
    if (DESKTOP ? IS_WIN && (helloUser ? AUTH.methods[helloUser.id]?.hello : Object.values(AUTH.methods).some(m => m.hello)) : true) b.push(['hello', 'faceid', 'Windows Hello']);
    if (DESKTOP && qrReady()) b.push(['qr', 'qr', 'Handy']);
    // gesperrt: Single Sign-On meldet eine andere Person an – dafür gibt es „Andere Person anmelden“
    const sso = ssoShown() && !isLockView() ? `<button type="button" class="btn btn-secondary lg-sso" data-lg="sso">${/microsoft|entra|azure|office/i.test(ssoName() + ' ' + (CFG['sso.issuer'] || '')) ? MS_LOGO : ic('building', 'i-sm')}${esc(ssoName())}</button>` : '';
    if (!sso && !b.length) return '';
    return `<div class="lg-or"><span>Anmeldung mit</span></div><div class="lg-alt">${sso}${b.length ? `<div class="lg-alt-row">${b.map(([k, i, l]) => `<button type="button" class="btn btn-secondary" data-lg="${k}">${ic(i, 'i-sm')}${l}</button>`).join('')}</div>` : ''}</div>`;
  };
  const keypad = () => `<div class="keypad lg-keypad" role="group" aria-label="Ziffernblock">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button type="button" data-k="${n}">${n}</button>`).join('')}<button type="button" class="fn" data-k="clear" aria-label="Eingabe löschen">C</button><button type="button" data-k="0">0</button><button type="button" class="fn" data-k="back" aria-label="Letzte Ziffer löschen">${ic('chevron-left')}</button></div>`;
  const noPwYet = () => DESKTOP && !Object.values(AUTH.methods).some(m => m.passwort);

  /* Schritt: Anmeldeformular (auch Sperre) */
  const renderForm = () => {
    st.step = 'form'; st.seq++;
    const lockV = isLockView(), u = st.user, pin = st.art === 'pin';
    const userField = lockV ? '' : `<label class="field"><span>Benutzername</span><input class="input lg-in" id="lgUser" name="username" autocomplete="username" autocapitalize="off" spellcheck="false" value="${esc(st.login)}" placeholder="vorname.nachname"></label>`;
    const secretField = pin
      ? `<label class="field"><span>PIN</span><input class="input lg-in lg-pin" id="lgPin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off"></label>${keypad()}`
      : `${pwField('lgPass', 'Passwort', 'current-password')}<div class="lg-caps" id="lgCaps" hidden>${ic('alert', 'i-xs')}Feststelltaste ist aktiv</div>`;
    const stayRow = !lockV && st.mode === 'login' && merkenTage() > 0
      ? `<label class="lg-check"><input type="checkbox" id="lgStay" ${LG.get('merken') ? 'checked' : ''}>Angemeldet bleiben</label>` : '<span></span>';
    body.innerHTML = `${lockV
        ? `<h1 class="login-h" id="lgTitle">Gesperrt</h1><div class="lg-who">${avatarHTML(u, 'lg')}<div><b>${esc(u.name)}</b><span>${esc(u.role)} · gesperrt seit ${esc(since)}</span></div></div>`
        : `<h1 class="login-h" id="lgTitle">${st.other ? 'Andere Person anmelden' : 'Anmelden'}</h1>`}
      ${!lockV && noPwYet() && !pin ? `<div class="lg-note">${ic('info', 'i-sm')}<span><b>Neu: Anmeldung mit Benutzername.</b> Benutzername ist vorname.nachname (z. B. max.muster) oder Ihre Personalnummer, als Passwort gilt zunächst Ihre bisherige PIN.</span></div>` : ''}
      <form class="login-form" id="lgForm" novalidate>
        ${userField}${secretField}
        ${pin ? '' : `<div class="lg-row">${stayRow}<button type="button" class="login-link" data-lg="vergessen">Passwort vergessen?</button></div>`}
        ${pin && !lockV ? `<div class="lg-row">${stayRow}</div>` : ''}
        ${errHTML()}
        <button class="btn btn-primary btn-block lg-go" id="lgGo">${lockV ? 'Entsperren' : 'Anmelden'}</button>
      </form>
      ${st.mode === 'lock' ? `<div class="lg-links">${lockV ? `<button type="button" class="login-link" data-lg="other">Andere Person anmelden</button>` : `<button type="button" class="login-link" data-lg="back-lock">${ic('chevron-left', 'i-xs')}Zurück zur Sperre (${esc(st.user.name)})</button>`}</div>` : ''}
      ${altButtons()}`;
    const first = lockV ? (pin ? '#lgPin' : '#lgPass') : (!st.login ? '#lgUser' : pin ? '#lgPin' : '#lgPass');
    setTimeout(() => $l(first)?.focus(), 40);
  };

  /* Schritt: Code aus der Authenticator-App */
  const renderTotp = () => {
    st.step = 'totp'; st.err = '';
    body.innerHTML = `<h1 class="login-h" id="lgTitle">Bestätigungscode</h1><p class="login-sub">Ihr Konto ist mit Zwei-Faktor geschützt. Bitte den 6‑stelligen Code aus der Authenticator-App eingeben.</p>
      <form class="login-form" id="lgForm" novalidate><label class="field"><span>Code</span><input class="input lg-in lg-code" id="lgCode" inputmode="numeric" pattern="[0-9 ]*" autocomplete="one-time-code" maxlength="7" placeholder="000 000"></label>
      ${errHTML()}<button class="btn btn-primary btn-block lg-go" id="lgGo">Bestätigen</button></form>
      <div class="lg-links"><button type="button" class="login-link" data-lg="zurueck">${ic('chevron-left', 'i-xs')}Zurück</button></div>`;
    setTimeout(() => $l('#lgCode')?.focus(), 40);
  };

  /* Schritt: Passwort festlegen (nach der Anmeldung mit PIN im Passwortfeld) */
  const renderSetPw = () => {
    st.step = 'setpw'; st.err = '';
    const u = st.done.user;
    body.innerHTML = `<h1 class="login-h" id="lgTitle">Passwort festlegen</h1>
      <p class="login-sub">Willkommen, ${esc(u.name.split(' ')[0])}. Sie haben sich mit Ihrer PIN angemeldet – legen Sie jetzt ein eigenes Passwort fest.${pinLoginOn() ? ' Die PIN bleibt für Freigaben und die PIN-Anmeldung.' : ''}</p>
      <div class="lg-who sm">${avatarHTML(u)}<div><span>Benutzername</span><b class="mono">${esc(st.done.login || loginOf(u))}</b></div></div>
      <form class="login-form" id="lgForm" novalidate>
        <input type="text" autocomplete="username" value="${esc(st.done.login || loginOf(u))}" hidden>
        ${pwField('lgNew', 'Neues Passwort', 'new-password')}
        ${pwField('lgNew2', 'Passwort wiederholen', 'new-password')}
        <div class="lg-caps" id="lgCaps" hidden>${ic('alert', 'i-xs')}Feststelltaste ist aktiv</div>
        <ul class="lg-rules" id="lgRules"><li data-r="len">mindestens 10 Zeichen</li><li data-r="mix">Buchstaben und Ziffern</li><li data-r="same">beide Eingaben gleich</li></ul>
        ${errHTML()}<button class="btn btn-primary btn-block lg-go" id="lgGo">Passwort speichern</button>
      </form>
      <div class="lg-links"><button type="button" class="login-link" data-lg="${pinLoginOn() ? 'spaeter' : 'abbruch'}">${pinLoginOn() ? 'Später festlegen' : 'Abbrechen'}</button></div>`;
    setTimeout(() => $l('#lgNew')?.focus(), 40);
  };
  const pwRules = () => {
    const a = $l('#lgNew')?.value || '', b = $l('#lgNew2')?.value || '';
    const r = {len: [...a].length >= 10, mix: /\d/.test(a) && /\p{L}/u.test(a), same: !!a && a === b};
    $$('#lgRules li', el).forEach(li => li.classList.toggle('ok', !!r[li.dataset.r]));
    return r;
  };

  /* Schritt: Hinweistexte */
  const renderInfo = kind => {
    st.step = 'info';
    const pinTxt = pinLoginOn() ? ' Bis dahin können Sie sich über <b>PIN</b> mit Ihrer PIN anmelden.' : '';
    body.innerHTML = kind === 'vergessen'
      ? `<h1 class="login-h" id="lgTitle">Passwort vergessen?</h1><div class="lg-help"><p>Kontor läuft bei Ihnen im Haus – es gibt keinen Versand per E-Mail. Wenden Sie sich an Ihre Filialleitung: ein <b>Administrator</b> setzt ein neues Passwort unter <b>Stammdaten › Benutzer › Anmeldung</b>.${pinTxt}</p></div>
        <button type="button" class="btn btn-secondary btn-block lg-go" data-lg="zurueck">${ic('chevron-left', 'i-sm')}Zurück zur Anmeldung</button>`
      : `<h1 class="login-h" id="lgTitle">Hilfe zur Anmeldung</h1><div class="lg-help">
          <p><b>Benutzername:</b> vorname.nachname (z. B. max.muster), Ihre E-Mail-Adresse oder Ihre Personalnummer. Groß-/Kleinschreibung spielt keine Rolle.</p>
          <p><b>Passwort:</b> mindestens 10 Zeichen mit Buchstaben und Ziffern. Wer noch keines hat, meldet sich mit der PIN an und legt danach eines fest.</p>
          ${pinLoginOn() ? '<p><b>PIN:</b> an der Kasse schneller – Benutzername und 4‑stellige PIN.</p>' : ''}
          <p><b>Sperre:</b> nach 5 Fehlversuchen ist die Anmeldung 2 Minuten gesperrt.</p>
          ${merkenTage() ? `<p><b>Angemeldet bleiben:</b> dieser Arbeitsplatz merkt sich die Anmeldung ${merkenTage()} Tage – bis Sie sich abmelden. Nur an eigenen Geräten verwenden.</p>` : ''}
          ${ssoReady() ? `<p><b>${esc(ssoName())}:</b> Anmeldung mit dem Firmenkonto im Browser.</p>` : ''}</div>
        <button type="button" class="btn btn-secondary btn-block lg-go" data-lg="zurueck">${ic('chevron-left', 'i-sm')}Zurück zur Anmeldung</button>`;
    setTimeout(() => $l('[data-lg="zurueck"]')?.focus(), 40);
  };

  /* Schritt: warten (Single Sign-On, Windows Hello, Handy) */
  const renderWait = (icon, msg, extra = '') => {
    st.step = 'wait';
    body.innerHTML = `<h1 class="login-h" id="lgTitle">${isLockView() ? 'Entsperren' : 'Anmelden'}</h1><div class="lg-wait"><div class="authwait"><div class="ring">${icon}</div><p>${esc(msg)}</p>${extra}</div></div>
      <button type="button" class="btn btn-secondary btn-block" data-lg="zurueck">Abbrechen</button>`;
  };

  /* Abschluss: Zugangsprofil, Filiale, „Angemeldet bleiben“ */
  const finish = async (u, method, {fromToken = false} = {}) => {
    let zg; try { zg = typeof accessCheck === 'function' ? accessCheck(u.name, u.roleKey) : {ok: true}; } catch (e) { zg = {ok: false, grund: `Zugangsprofil konnte nicht geprüft werden (${e?.message || e})`}; }
    if (!zg.ok) { Hooks.emit('auth.denied', {benutzer: u.name, grund: 'Zugangsprofil', detail: zg.grund || ''}); return deny(zg.grund || 'Anmeldung nicht erlaubt (Zugangsprofil)'); }
    if (!userAtThisFiliale(u)) { Hooks.emit('auth.denied', {benutzer: u.name, grund: 'Filiale'}); return deny('Keine Anmeldung an dieser Filiale (Zuordnung unter Benutzer › Zugeordnete Filialen)'); }
    const prev = S.user, same = st.mode === 'lock' && prev?.id === u.id;
    if (DESKTOP && !fromToken && !same) {
      const old = LG.get('token'); if (old) { LG.set('token', ''); invoke('auth_forget', {token: old}).catch(() => {}); }
      if (st.stay && merkenTage() > 0) { try { LG.set('token', await invoke('auth_remember_issue', {user: u.id})); } catch (e) { toast('„Angemeldet bleiben“ nicht möglich', {t2: `${e?.message || e} – beim nächsten Start bitte neu anmelden`, type: 'warn', dur: 8000}); } }
    }
    S.user = u; S.locked = false; S.started = true; S.lockKey = null;
    LG.set('gesperrt', '');
    Hooks.emit('auth.login', {benutzer: u.name, rolle: u.role, methode: method, kasse: CFG['kasse.id']});
    el.classList.add('closing'); setTimeout(() => el.remove(), reduced() ? 0 : 320);
    renderMe(); renderTopbar(); if (S.view === 'dashboard') renderDashboard();
    toast(same ? `Entsperrt – ${u.name.split(' ')[0]}` : `Willkommen, ${u.name.split(' ')[0]}`, {t2: `${method} · ${u.role}`, type: 'pos', icon: 'user'});
    if (DESKTOP && !same && ['admin', 'leitung'].includes(u.roleKey)) invoke('users_default_pins').then(l => { if (l.length) toast('Erst-PIN noch aktiv', {t2: `${l.map(s => s.replace(/\s\d+$/, '')).join(', ')} – bitte unter Stammdaten › Benutzer eine eigene PIN vergeben`, type: 'warn', dur: 9000}); }).catch(() => {});
    setTimeout(() => S.view === 'kasse' && $('#posSearch')?.focus(), 340);
  };
  const deny = msg => { setBusy(false); el.classList.remove('pending'); st.done = null; renderForm(); showErr(msg); };

  /* Formular absenden */
  const submit = async () => {
    if (st.busy) return;
    if (st.step === 'totp') {
      const c = ($l('#lgCode')?.value || '').replace(/\D/g, '');
      if (c.length !== 6) return showErr('Bitte den 6‑stelligen Code eingeben', '#lgCode');
      return attempt(c);
    }
    if (st.step === 'setpw') return savePw();
    const lockV = isLockView();
    const login = lockV ? loginOf(st.user) : ($l('#lgUser')?.value || '').trim();
    const secret = st.art === 'pin' ? ($l('#lgPin')?.value || '').replace(/\D/g, '') : ($l('#lgPass')?.value || '');
    if (!lockV) st.login = login;
    if (!login) return showErr('Bitte Benutzernamen eingeben', '#lgUser');
    if (!secret) return showErr(st.art === 'pin' ? 'Bitte PIN eingeben' : 'Bitte Passwort eingeben', st.art === 'pin' ? '#lgPin' : '#lgPass');
    st.stay = !!$l('#lgStay')?.checked; if ($l('#lgStay')) LG.set('merken', st.stay ? '1' : '');
    st.pending = {login, secret, art: st.art};
    return attempt();
  };
  const attempt = async code => {
    const p = st.pending; if (!p) return renderForm();
    setBusy(true); const seq = ++st.seq;
    try {
      const r = await lgVerify({...p, code});
      if (seq !== st.seq) return;
      if (isLockView() && r.user.id !== st.user.id) throw new Error('Benutzername oder Passwort falsch');
      st.pending = null;
      if (!isLockView()) LG.set('last', p.login);
      const method = (r.methode || (p.art === 'pin' ? 'PIN' : 'Passwort')) + (code ? ' + 2FA' : '');
      if (r.passwort_fehlt && DESKTOP) { setBusy(false); st.done = {user: r.user, method, login: r.login}; return renderSetPw(); }
      await finish(r.user, method);
    } catch (e) {
      if (seq !== st.seq) return;
      setBusy(false);
      const m = String(e?.message ?? e);
      if (m === 'TOTP') return renderTotp();
      if (st.step === 'totp') { const c = $l('#lgCode'); if (c) c.value = ''; return showErr(m, '#lgCode'); }
      st.pending = null;
      Hooks.emit('auth.login.failed', {benutzer: isLockView() ? st.user.name : p.login, methode: p.art === 'pin' ? 'PIN' : 'Passwort'});
      const f = p.art === 'pin' ? '#lgPin' : '#lgPass'; const fi = $l(f); if (fi) fi.value = '';
      showErr(m, f);
    }
  };
  const savePw = async () => {
    const r = pwRules(), pw = $l('#lgNew').value;
    if (!r.len || !r.mix) return showErr('Passwort: mindestens 10 Zeichen mit Buchstaben und Ziffern', '#lgNew');
    if (!r.same) return showErr('Die beiden Eingaben stimmen nicht überein', '#lgNew2');
    const {user: u, method, login} = st.done;
    setBusy(true);
    try { await invoke('auth_password_set', {user: u.id, login: login || loginOf(u), password: pw, by: u.name}); }
    catch (e) { setBusy(false); return showErr(String(e?.message ?? e), '#lgNew'); }
    loadAuth();
    toast('Passwort festgelegt', {t2: `Ab jetzt: ${login || loginOf(u)} + Passwort`, type: 'pos', icon: 'lock'});
    await finish(u, method);
  };

  /* weitere Wege */
  const alt = async k => {
    if (st.busy) return;
    if (k === 'pin' || k === 'pw') { st.login = ($l('#lgUser')?.value ?? st.login).trim(); st.art = k === 'pin' ? 'pin' : 'passwort'; st.err = ''; return renderForm(); }
    st.stay = !!$l('#lgStay')?.checked; if ($l('#lgStay')) LG.set('merken', st.stay ? '1' : '');
    const seq = ++st.seq, live = () => seq === st.seq && document.contains(el);
    const fail = (e, methode) => { if (!live()) return; st.busy = false; renderForm(); showErr(String(e?.message ?? e)); Hooks.emit('auth.login.failed', {benutzer: st.user?.name || st.login, methode}); };
    const ok = async (u, method) => { if (!live()) return; const su = STAFF.find(s => s.id === u.id) || (await loadUsers(), STAFF.find(s => s.id === u.id)); if (!su) return fail('Benutzer nicht gefunden', method); st.busy = false; await finish(su, method); };
    if (k === 'sso') {
      renderWait(/microsoft|entra|azure|office/i.test(ssoName() + ' ' + (CFG['sso.issuer'] || '')) ? MS_LOGO.replace('lg-ms', 'lg-ms lg') : ic('building'), `Anmeldung über ${ssoName()} im Browser …`, '<p class="muted" style="font-size:12px">Nach der Anmeldung das Browserfenster schließen.</p>');
      if (!DESKTOP) { await wait(reduced() ? 150 : 1300); return ok(isLockView() ? st.user : (lgFind(st.login) || S.user || STAFF[0]), ssoName()); }
      try { return ok(await invoke('auth_sso'), ssoName()); } catch (e) { return fail(e, 'sso'); }
    }
    if (k === 'hello') {
      const u = isLockView() ? st.user : lgFind($l('#lgUser')?.value || st.login);
      if (!u) return showErr('Für Windows Hello zuerst den Benutzernamen eingeben', '#lgUser');
      if (DESKTOP && !AUTH.methods[u.id]?.hello) return showErr(`Windows Hello ist für ${u.name} nicht eingerichtet (Benutzermenü › Anmeldung & Passwort)`);
      if (!isLockView()) { st.login = ($l('#lgUser')?.value || '').trim(); LG.set('last', st.login); }
      renderWait(ic('faceid'), 'Windows Hello · bitte bestätigen …');
      if (!DESKTOP) { await wait(reduced() ? 150 : 1300); return ok(u, 'Windows Hello'); }
      try { return ok(await invoke('auth_hello', {user: u.id, enable: false}), 'Windows Hello'); } catch (e) { return fail(e, 'hello'); }
    }
    if (k === 'qr') {
      let r; try { r = await invoke('auth_qr_start'); } catch (e) { return fail(e, 'qr'); }
      let svg = ''; try { svg = await invoke('qr_svg', {text: r.url}); } catch { /* ohne Bild */ }
      if (!live()) return;
      st.step = 'wait';
      body.innerHTML = `<h1 class="login-h" id="lgTitle">Mit dem Handy</h1><p class="login-sub">Mit dem Handy scannen, auf dem <b>Kontor mobil</b> angemeldet ist, und dort bestätigen.</p>
        <div class="lg-qr"><div class="qr-box">${svg.replace('<svg', '<svg width="176" height="176"')}</div><span class="thinking" style="font-size:12px"><b>Warte auf Bestätigung …</b></span></div>
        <button type="button" class="btn btn-secondary btn-block" data-lg="zurueck">Abbrechen</button>`;
      const t0 = Date.now();
      while (live()) {
        await new Promise(res => setTimeout(res, 1500));
        if (!live()) return;
        try { const u = await invoke('auth_qr_poll', {token: r.token}); if (u) return ok(u, 'Handy (QR)'); } catch (e) { return fail(e, 'qr'); }
        if (Date.now() - t0 > 175000) return fail('QR-Code abgelaufen – bitte neu starten', 'qr');
      }
    }
  };

  /* Bedienung */
  el.addEventListener('submit', e => { e.preventDefault(); submit(); });
  el.addEventListener('click', e => {
    const k = e.target.closest('[data-k]');
    if (k) {
      const p = $l('#lgPin'); if (!p || st.busy) return;
      p.value = k.dataset.k === 'back' ? p.value.slice(0, -1) : k.dataset.k === 'clear' ? '' : (p.value + k.dataset.k).slice(0, 4);
      return pinChanged();
    }
    const b = e.target.closest('[data-lg]'); if (!b) return;
    const a = b.dataset.lg;
    if (a === 'eye') {
      const i = $l('#' + b.dataset.for); if (!i) return;
      const show = i.type === 'password'; i.type = show ? 'text' : 'password';
      b.setAttribute('aria-pressed', show); b.setAttribute('aria-label', show ? 'Passwort verbergen' : 'Passwort anzeigen'); b.innerHTML = ic(show ? 'eye-off' : 'eye'); i.focus();
      return;
    }
    if (a === 'hilfe' || a === 'vergessen') { if (st.busy) return; if (st.step === 'form') st.login = ($l('#lgUser')?.value ?? st.login).trim(); return renderInfo(a); }
    if (a === 'zurueck') { st.seq++; setBusy(false); st.err = ''; st.pending = null; return renderForm(); }
    if (a === 'other') { if (st.busy) return; st.other = true; st.login = ''; st.art = 'passwort'; st.err = ''; return renderForm(); }
    if (a === 'back-lock') { if (st.busy) return; st.other = false; st.art = pinLoginOn() ? 'pin' : 'passwort'; st.err = ''; return renderForm(); }
    if (a === 'spaeter') { const {user: u, method} = st.done; return finish(u, method); }
    if (a === 'abbruch') { st.done = null; st.err = ''; return renderForm(); }
    return alt(a);
  });
  const pinChanged = () => {
    const p = $l('#lgPin'); if (!p) return;
    p.value = p.value.replace(/\D/g, '').slice(0, 4);
    if (st.err) { st.err = ''; const b = $l('#lgErr'); if (b) b.hidden = true; }
    if (p.value.length === 4 && (isLockView() || ($l('#lgUser')?.value || '').trim())) submit();
  };
  el.addEventListener('input', e => {
    if (st.err && e.target.id !== 'lgPin') { st.err = ''; const eb = $l('#lgErr'); if (eb) eb.hidden = true; }   // neue Eingabe: alte Meldung weg
    if (e.target.id === 'lgPin') return pinChanged();
    if (e.target.id === 'lgCode' && e.target.value.replace(/\D/g, '').length === 6) return submit();
    if (e.target.id === 'lgNew' || e.target.id === 'lgNew2') pwRules();
  });
  const caps = e => { const c = $l('#lgCaps'); if (c && e.getModifierState && e.target.matches?.('#lgPass,#lgNew,#lgNew2')) c.hidden = !e.getModifierState('CapsLock'); };
  el.addEventListener('keyup', caps); el.addEventListener('keydown', caps);
  S.lockKey = e => {
    if (e.key === 'Tab') {
      const fs = $$('button:not([disabled]),input:not([disabled]):not([hidden])', el).filter(x => x.offsetParent !== null);
      if (!fs.length) return;
      const i = fs.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { fs[fs.length - 1].focus(); e.preventDefault(); }
      else if (!e.shiftKey && (i === -1 || i === fs.length - 1)) { fs[0].focus(); e.preventDefault(); }
      return;
    }
    if (e.key === 'Escape' && st.step !== 'form' && st.step !== 'setpw' && !st.busy) { e.preventDefault(); st.seq++; st.err = ''; return renderForm(); }
    // Ziffern gehen in die PIN, auch wenn gerade eine Schaltfläche den Fokus hat
    const p = $l('#lgPin');
    if (p && document.activeElement !== p && !isTyping(e.target) && /^\d$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); p.focus(); p.value += e.key; pinChanged(); }
  };

  /* Start */
  if (opts.token) {
    (async () => {
      let u = null;
      try { u = await invoke('auth_remember', {token: opts.token}); } catch { /* */ }
      const su = u && STAFF.find(s => s.id === u.id);
      if (su) return finish(su, 'Angemeldet bleiben', {fromToken: true});
      LG.set('token', ''); el.classList.remove('pending'); renderForm();
    })();
    renderForm();
  } else renderForm();
  if (st.err) showErr(st.err);
  Hooks.emit('pos.locked', {kasse: CFG['kasse.id'], benutzer: S.user?.name});
}

/** Beim Start: gemerkte Anmeldung einlösen, sonst Anmeldebildschirm */
async function loginStart() {
  const t = LG.get('token'), gesperrt = LG.get('gesperrt');
  if (t && merkenTage() <= 0) { LG.set('token', ''); invoke('auth_forget', {token: t}).catch(() => {}); }
  if (gesperrt) {
    // Beim Beenden war der Arbeitsplatz gesperrt: wieder gesperrt starten, nicht automatisch anmelden
    let u = null;
    const cover = document.createElement('div'); cover.className = 'login pending'; document.body.appendChild(cover);   // App bis dahin verdeckt
    if (t && merkenTage() > 0) { try { u = await invoke('auth_remember', {token: t, gesperrt: true}); } catch { /* */ } }
    cover.remove();
    const su = u && u.id === gesperrt && STAFF.find(s => s.id === u.id);
    if (su) { S.user = su; S.started = true; renderMe(); return lock({mode: 'lock'}); }
    LG.set('gesperrt', '');
    if (t) { LG.set('token', ''); invoke('auth_forget', {token: t}).catch(() => {}); }
    return lock({mode: 'login'});
  }
  lock({mode: 'login', token: t && merkenTage() > 0 ? t : ''});
}
/** Abmelden: gemerkte Anmeldung dieses Arbeitsplatzes löschen, zurück zur Anmeldung */
function logout() {
  const t = LG.get('token'); LG.set('token', ''); LG.set('gesperrt', '');
  if (DESKTOP && t) invoke('auth_forget', {token: t}).catch(() => {});
  Hooks.emit('auth.logout', {benutzer: S.user?.name, kasse: CFG['kasse.id']});
  lock({mode: 'login'});
}
