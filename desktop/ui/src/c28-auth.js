
/* ════════════════════════════════════════════════════════════════════
   38 · ANMELDEMETHODEN — PIN (Standard), Passwort, Handy-QR (Freigabe
   von einem angemeldeten Handy), Windows Hello, Single Sign-On über
   OpenID Connect (Microsoft Entra ID, Google Workspace, Keycloak …).
   ════════════════════════════════════════════════════════════════════ */
const AUTH = {methods: {}};
const IS_WIN = /Windows/i.test(navigator.userAgent);
Object.assign(DEFAULTS, {'sso.name': 'Microsoft Entra ID', 'sso.issuer': '', 'sso.client_id': '', 'sso.client_secret': ''});
Object.keys(DEFAULTS).forEach(k => { if (!(k in CFG)) CFG[k] = DEFAULTS[k]; });
async function loadAuth() { if (!DESKTOP) return; try { AUTH.methods = await invoke('auth_methods'); } catch { AUTH.methods = {}; } }
const ssoReady = () => !!(CFG['sso.issuer'] && CFG['sso.client_id']);
const qrReady = () => !!(CFG['api.aktiv'] && CFG['api.lan']);

async function openLoginEditor(u) {
  const self = u.id === S.user.id;
  let by; try { by = self ? {name: S.user.name} : (await stepUp({title: 'Anmeldung bearbeiten', text: u.name, admin: true})).by; } catch { return; }
  const m = AUTH.methods[u.id] || {};
  const el = openLayer(`<div class="modal" style="width:min(520px,100%)" role="dialog" aria-modal="true" aria-label="Anmeldung"><div class="m-head"><div class="m-ic">${ic('usbkey')}</div><div><h2>Anmeldung · ${esc(u.name)}</h2><p>Benutzername, Passwort, Windows Hello · die PIN bleibt für Freigaben</p></div><button class="btn btn-ghost btn-icon x" data-close aria-label="Schließen">${ic('x')}</button></div>
    <div class="m-body" style="display:grid;gap:14px">
      <label class="field"><span>Benutzername <span class="muted">(Single Sign-On ordnet über Benutzername oder E-Mail im Profil zu)</span></span><input class="input" id="leLogin" value="${esc(m.login || '')}" placeholder="vorname.nachname" autocomplete="off" spellcheck="false"></label>
      ${self && m.passwort ? `<label class="field"><span>Aktuelles Passwort <span class="muted">(zum Ändern oder Entfernen)</span></span><input class="input" id="leCur" type="password" autocomplete="current-password"></label>` : ''}
      <div class="ed-grid"><label class="field"><span>${m.passwort ? 'Neues Passwort' : 'Passwort (optional)'}</span><input class="input" id="lePw" type="password" autocomplete="new-password" placeholder="mind. 10 Zeichen"></label><label class="field"><span>Wiederholen</span><input class="input" id="lePw2" type="password" autocomplete="new-password"></label></div>
      ${m.passwort ? `<div><button class="btn btn-ghost btn-sm" id="lePwOff">${ic('trash', 'i-sm')}Passwort entfernen</button></div>` : ''}
      <div class="set-row" style="padding:10px 0;border-bottom:0"><div><div class="set-l">Windows Hello ${m.hello ? '<span class="pill pos" style="height:20px">aktiv</span>' : ''}</div><div class="set-h">${IS_WIN ? (self ? 'Gesicht, Fingerabdruck oder Geräte-PIN dieses PCs' : 'Kann nur die Person selbst an ihrem PC einrichten') : 'nur unter Windows'}</div></div><div class="set-c">${m.hello ? `<button class="btn btn-secondary btn-sm" id="leHelloOff">Ausschalten</button>` : `<button class="btn btn-secondary btn-sm" id="leHello" ${IS_WIN && self ? '' : 'disabled'}>${ic('faceid', 'i-sm')}Einrichten</button>`}</div></div>
    </div>
    <div class="m-foot"><span class="sp"></span><button class="btn btn-secondary" data-close>Abbrechen</button><button class="btn btn-primary" id="leSave">${ic('check', 'i-sm')}Speichern</button></div></div>`, {focus: '#leLogin'});
  const after = async msg => { await loadAuth(); usrRefresh(); if (msg) toast(msg, {type: 'pos', icon: 'usbkey', t2: u.name}); };
  // eigenes Passwort ändern/entfernen: erst das aktuelle bestätigen (ein offener Arbeitsplatz reicht nicht)
  const curOk = async () => {
    if (!(self && m.passwort)) return true;
    const f = $('#leCur', el), cur = f.value;
    if (!cur) { f.focus(); toast('Bitte das aktuelle Passwort eingeben', {type: 'warn'}); return false; }
    try { await invoke('auth_login', {login: m.login, secret: cur, art: 'passwort'}); return true; }
    catch (err) { if (String(err) === 'TOTP') return true; f.value = ''; shakeEl(f); toast('Aktuelles Passwort stimmt nicht', {t2: String(err), type: 'warn'}); return false; }
  };
  el.addEventListener('click', async e => {
    if (e.target.closest('#lePwOff')) { if (!(await curOk())) return; try { await invoke('auth_password_clear', {user: u.id, by: by.name}); } catch (err) { return toast('Fehler', {t2: String(err), type: 'warn'}); } closeLayer(el); return after('Passwort entfernt'); }
    if (e.target.closest('#leHello')) { try { await invoke('auth_hello', {user: u.id, enable: true}); } catch (err) { return toast('Windows Hello nicht eingerichtet', {t2: String(err), type: 'warn', dur: 7000}); } closeLayer(el); return after('Windows Hello eingerichtet'); }
    if (e.target.closest('#leHelloOff')) { try { await invoke('auth_hello_off', {user: u.id}); } catch (err) { return toast('Fehler', {t2: String(err), type: 'warn'}); } closeLayer(el); return after('Windows Hello ausgeschaltet'); }
    if (e.target.closest('#leSave')) {
      const login = $('#leLogin', el).value.trim(), pw = $('#lePw', el).value, pw2 = $('#lePw2', el).value;
      if (pw !== pw2) return toast('Passwörter stimmen nicht überein', {type: 'warn'});
      if (pw && !(await curOk())) return;
      try { await invoke('auth_password_set', {user: u.id, login, password: pw || null, by: by.name}); } catch (err) { return toast('Nicht gespeichert', {t2: String(err), type: 'warn'}); }
      closeLayer(el); after(pw ? 'Passwort gesetzt' : 'Benutzername gespeichert');
    }
  });
}

/* ── Einstellungen → Single Sign-On ── */
SET_SECTIONS.splice(SET_SECTIONS.findIndex(s => s[0] === 'benutzer') + 1, 0, ['sso', 'Single Sign-On', 'usbkey']);
{
  const _rs = renderSettings;
  renderSettings = function () {
    _rs();
    const a = $('#sec-benutzer'); if (!a) return;
    a.insertAdjacentHTML('afterend', `<section class="set-sec" id="sec-sso"><h2>Single Sign-On</h2><p>Anmeldung mit dem Firmenkonto über OpenID Connect – z. B. <b>Microsoft Entra ID</b> (Azure AD), <b>Google Workspace</b>, Keycloak oder AD FS. Kontor öffnet den Browser, die Person meldet sich beim Anbieter an, Kontor prüft die Signatur und ordnet die Person über Benutzername oder E-Mail im Profil zu (Stammdaten › Benutzer). Am Anmeldebildschirm erscheint dann die Schaltfläche unter „Anmeldung mit“.</p><div class="card">
      ${field('sso.name', 'Bezeichnung am Anmeldebildschirm', 'z. B. Microsoft Entra ID, Google')}
      ${field('sso.issuer', 'Aussteller (Issuer-URL)', 'Entra ID: https://login.microsoftonline.com/<Mandanten-ID>/v2.0 · Google: https://accounts.google.com')}
      ${field('sso.client_id', 'Client-ID (Anwendungs-ID)', 'aus der App-Registrierung')}
      ${field('sso.client_secret', 'Client-Geheimnis', 'nur falls der Anbieter eines verlangt (Google: ja, Entra „Mobile & Desktop“: nein)', 'password')}
      <div class="set-row" style="border-bottom:0"><div><div class="set-l">Weiterleitungs-URI beim Anbieter</div><div class="set-h"><span class="mono">http://127.0.0.1</span> (Plattform „Mobilgerät und Desktop“ bzw. „Desktop-App“) – Kontor wählt den Port selbst.</div></div><div class="set-c"><button class="btn btn-secondary btn-sm" data-sso="test" ${DESKTOP ? '' : 'disabled'}>${ic('building', 'i-sm')}Testen</button></div></div></div></section>`);
  };
}
function bindAuth() {
  $('#view-einstellungen').addEventListener('click', async e => {
    if (!e.target.closest('[data-sso="test"]')) return;
    if (!ssoReady()) return toast('Aussteller und Client-ID eintragen', {type: 'warn'});
    toast('Browser öffnet sich …', {icon: 'building'});
    try { const u = await invoke('auth_sso'); toast('Single Sign-On funktioniert', {t2: `angemeldet als ${u.name}`, type: 'pos', icon: 'check'}); } catch (err) { toast('Single Sign-On fehlgeschlagen', {t2: String(err), type: 'warn', dur: 9000}); }
  });
}
