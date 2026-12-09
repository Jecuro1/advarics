//! Weitere Anmeldemethoden neben der PIN:
//!  · Benutzername/E-Mail + Passwort (PBKDF2-SHA256)
//!  · Single Sign-On über OpenID Connect (Microsoft Entra ID, Google Workspace, Keycloak, AD FS …)
//!    – Autorisierungscode mit PKCE im Standard-Browser, Rückmeldung an einen lokalen Port,
//!    Prüfung der ID-Token-Signatur (RS256/ES256) über die Schlüssel des Anbieters
//!  · Windows Hello (Gesicht, Fingerabdruck, Geräte-PIN) – nur unter Windows
//! Die Freigabe per Handy-QR liegt in mobile.rs.

use crate::db;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use rand_core::{OsRng, RngCore};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

const PW_ROUNDS: u32 = 120_000;

fn rand_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn pw_hash(salt: &str, pw: &str) -> String {
    let mut out = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(pw.as_bytes(), salt.as_bytes(), PW_ROUNDS, &mut out);
    out.iter().map(|b| format!("{b:02x}")).collect()
}

/* ── Passwort ── */

pub fn password_set(c: &Connection, user: &str, login: &str, pw: Option<&str>) -> Result<(), String> {
    let login = login.trim().to_lowercase();
    if login.len() < 3 {
        return Err("Benutzername/E-Mail zu kurz".into());
    }
    if c.query_row("SELECT 1 FROM users WHERE lower(login) = ?1 AND id <> ?2 AND active = 1", params![login, user], |_| Ok(())).optional().map_err(|e| e.to_string())?.is_some() {
        return Err("Diesen Benutzernamen hat bereits jemand".into());
    }
    match pw {
        Some(p) => {
            if p.chars().count() < 10 || !p.chars().any(|c| c.is_ascii_digit()) || !p.chars().any(|c| c.is_alphabetic()) {
                return Err("Passwort: mindestens 10 Zeichen mit Buchstaben und Ziffern".into());
            }
            let salt = rand_hex(16);
            c.execute("UPDATE users SET login = ?2, pw_hash = ?3, pw_salt = ?4, updated_at = ?5 WHERE id = ?1", params![user, login, pw_hash(&salt, p), salt, db::now()]).map_err(|e| e.to_string())?;
        }
        None => {
            c.execute("UPDATE users SET login = ?2, updated_at = ?3 WHERE id = ?1", params![user, login, db::now()]).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn password_clear(c: &Connection, user: &str) -> Result<(), String> {
    c.execute("UPDATE users SET pw_hash = NULL, pw_salt = NULL, updated_at = ?2 WHERE id = ?1", params![user, db::now()]).map_err(|e| e.to_string())?;
    Ok(())
}

/// Anmeldung mit Benutzername/E-Mail + Passwort; liefert die Benutzer-ID (Sperre nach Fehlversuchen wie bei der PIN)
pub fn password_verify(c: &Connection, login: &str, pw: &str, code: Option<&str>) -> Result<String, String> {
    let row: Option<(String, Option<String>, Option<String>, Option<String>)> = c
        .query_row("SELECT id, pw_hash, pw_salt, locked_until FROM users WHERE lower(login) = ?1 AND active = 1", [login.trim().to_lowercase()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((id, Some(h), Some(salt), locked)) = row else { return Err("Benutzername oder Passwort falsch".into()) };
    if let Some(l) = locked.and_then(|l| chrono::DateTime::parse_from_rfc3339(&l).ok()) {
        if l > chrono::Local::now() {
            return Err("Zu viele Fehlversuche – bitte kurz warten".into());
        }
    }
    if pw_hash(&salt, pw) != h {
        let failed: i64 = c.query_row("UPDATE users SET failed = failed + 1 WHERE id = ?1 RETURNING failed", [&id], |r| r.get(0)).unwrap_or(0);
        if failed >= 5 {
            let until = (chrono::Local::now() + chrono::Duration::minutes(2)).to_rfc3339();
            let _ = c.execute("UPDATE users SET locked_until = ?2, failed = 0 WHERE id = ?1", params![id, until]);
        }
        return Err("Benutzername oder Passwort falsch".into());
    }
    if let Some(sec) = crate::security::totp_secret(c, &id) {
        match code {
            None => return Err("TOTP".into()),
            Some(k) if !crate::security::totp_check(&sec, k) => return Err("Code aus der Authenticator-App stimmt nicht".into()),
            _ => {}
        }
    }
    let _ = c.execute("UPDATE users SET failed = 0, locked_until = NULL WHERE id = ?1", [&id]);
    Ok(id)
}

pub fn methods(c: &Connection) -> Value {
    let mut st = match c.prepare("SELECT id, login, pw_hash IS NOT NULL, hello FROM users WHERE active = 1") {
        Ok(s) => s,
        Err(_) => return json!({}),
    };
    let m: serde_json::Map<String, Value> = st
        .query_map([], |r| Ok((r.get::<_, String>(0)?, json!({ "login": r.get::<_, Option<String>>(1)?, "passwort": r.get::<_, i64>(2)? != 0, "hello": r.get::<_, i64>(3)? != 0 }))))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default();
    Value::Object(m)
}

pub fn user_by_login(c: &Connection, login: &str) -> Option<String> {
    c.query_row("SELECT id FROM users WHERE lower(login) = ?1 AND active = 1", [login.trim().to_lowercase()], |r| r.get(0)).optional().ok().flatten()
}

/* ── Anmeldung am Startbildschirm ── */

fn norm(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}
fn sha_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Person zum eingegebenen Anmeldenamen: Benutzername, sonst E-Mail aus dem Profil, Personalnummer oder voller Name.
/// Nur eindeutige Treffer zählen – bei zwei gleichnamigen Personen hilft nur der Benutzername.
pub fn resolve_login(c: &Connection, login: &str) -> Option<String> {
    let l = norm(login);
    if l.is_empty() {
        return None;
    }
    if let Some(id) = user_by_login(c, &l) {
        return Some(id);
    }
    let mut st = c.prepare("SELECT id, nr, name, profile FROM users WHERE active = 1").ok()?;
    let rows: Vec<(String, Option<i64>, String, String)> = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).ok()?.filter_map(Result::ok).collect();
    let nr: Option<i64> = if l.chars().all(|ch| ch.is_ascii_digit()) { l.parse().ok() } else { None };
    let hits: Vec<&String> = rows
        .iter()
        .filter(|(_, n, name, p)| {
            let email = serde_json::from_str::<Value>(p).ok().and_then(|v| v["email"].as_str().map(norm)).unwrap_or_default();
            (!email.is_empty() && email == l) || (nr.is_some() && *n == nr) || norm(name) == l
        })
        .map(|r| &r.0)
        .collect();
    (hits.len() == 1).then(|| hits[0].clone())
}

/// Single Sign-On: nur über den Benutzernamen oder – bei einer vom Anbieter bestätigten E-Mail – über die E-Mail im Profil.
/// Personalnummer und Name zählen hier nicht: ohne Passwortprüfung entscheidet allein die Angabe des Anbieters.
pub fn sso_resolve(c: &Connection, ident: &str, email_bestaetigt: bool) -> Option<String> {
    let l = norm(ident);
    if l.is_empty() {
        return None;
    }
    if let Some(id) = user_by_login(c, &l) {
        return Some(id);
    }
    if !email_bestaetigt || !l.contains('@') {
        return None;
    }
    let mut st = c.prepare("SELECT id, profile FROM users WHERE active = 1").ok()?;
    let hits: Vec<String> = st
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?
        .filter_map(Result::ok)
        .filter(|(_, p)| serde_json::from_str::<Value>(p).ok().and_then(|v| v["email"].as_str().map(norm)).as_deref() == Some(l.as_str()))
        .map(|(id, _)| id)
        .collect();
    (hits.len() == 1).then(|| hits[0].clone())
}

/// Vorschlag für den Benutzernamen: vorname.nachname – Umlaute ausgeschrieben, nur a–z, 0–9 und Punkt
pub fn login_slug(first: &str, last: &str) -> String {
    let fold = |s: &str| -> String {
        let mut o = String::new();
        for ch in s.trim().to_lowercase().chars() {
            match ch {
                'ä' | 'æ' => o.push_str("ae"),
                'ö' | 'œ' => o.push_str("oe"),
                'ü' => o.push_str("ue"),
                'ß' => o.push_str("ss"),
                'á' | 'à' | 'â' | 'ã' | 'å' | 'ą' => o.push('a'),
                'é' | 'è' | 'ê' | 'ë' | 'ę' | 'ě' => o.push('e'),
                'í' | 'ì' | 'î' | 'ï' => o.push('i'),
                'ó' | 'ò' | 'ô' | 'õ' | 'ø' => o.push('o'),
                'ú' | 'ù' | 'û' | 'ů' => o.push('u'),
                'ç' | 'č' | 'ć' => o.push('c'),
                'š' | 'ś' => o.push('s'),
                'ž' | 'ź' | 'ż' => o.push('z'),
                'ñ' | 'ń' | 'ň' => o.push('n'),
                'ý' | 'ÿ' => o.push('y'),
                'ł' => o.push('l'),
                'ř' => o.push('r'),
                'đ' | 'ď' => o.push('d'),
                'ť' => o.push('t'),
                c if c.is_ascii_alphanumeric() => o.push(c),
                _ => o.push('.'),
            }
        }
        o
    };
    let mut out = String::new();
    for ch in format!("{}.{}", fold(first), fold(last)).chars() {
        if ch == '.' && (out.is_empty() || out.ends_with('.')) {
            continue;
        }
        out.push(ch);
    }
    out.trim_end_matches('.').to_string()
}

/// Personen ohne Benutzernamen bekommen einen: vorname.nachname, bei Gleichstand mit Personalnummer
pub fn ensure_logins(c: &Connection) -> Result<usize, String> {
    let rows: Vec<(String, String, Option<i64>, String)> = {
        let mut st = c.prepare("SELECT id, name, nr, profile FROM users WHERE login IS NULL OR trim(login) = '' ORDER BY nr, id").map_err(|e| e.to_string())?;
        let r = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).map_err(|e| e.to_string())?;
        r.filter_map(Result::ok).collect()
    };
    let taken = |l: &str| c.query_row("SELECT 1 FROM users WHERE lower(login) = ?1", [l], |_| Ok(())).optional().ok().flatten().is_some();
    let mut n = 0;
    for (id, name, nr, p) in rows {
        let prof: Value = serde_json::from_str(&p).unwrap_or_else(|_| json!({}));
        let (n1, n2) = name.trim().split_once(' ').unwrap_or((name.trim(), ""));
        let first = prof["vorname"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(n1);
        let last = prof["nachname"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(n2);
        let mut base = login_slug(first, last);
        if base.len() < 3 {
            base = format!("benutzer{}", nr.unwrap_or(0));
        }
        let mut cand = base.clone();
        if taken(&cand) {
            cand = format!("{base}{}", nr.unwrap_or(2));
        }
        let mut k = 2;
        while taken(&cand) {
            cand = format!("{base}{k}");
            k += 1;
        }
        c.execute("UPDATE users SET login = ?2 WHERE id = ?1", params![id, cand]).map_err(|e| e.to_string())?;
        n += 1;
    }
    Ok(n)
}

#[derive(Debug)]
pub struct LoginOk {
    pub id: String,
    /// mit der PIN im Passwortfeld angemeldet, weil noch kein Passwort festgelegt ist
    pub passwort_fehlt: bool,
    pub methode: &'static str,
}

fn login_failed(c: &Connection, id: &str) -> bool {
    let failed: i64 = c.query_row("UPDATE users SET failed = failed + 1 WHERE id = ?1 RETURNING failed", [id], |r| r.get(0)).unwrap_or(0);
    if failed >= 5 {
        let until = (chrono::Local::now() + chrono::Duration::minutes(2)).to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
        let _ = c.execute("UPDATE users SET locked_until = ?2, failed = 0 WHERE id = ?1", params![id, until]);
        return true;
    }
    false
}

/// Anmeldung mit Benutzername (oder E-Mail/Personalnummer/Name) und Passwort (`art` „passwort“) oder PIN (`art` „pin“).
/// Ohne eigenes Passwort gilt im Passwortfeld die PIN – der Umstieg von der reinen PIN-Anmeldung; die Person wird danach
/// gebeten, ein Passwort festzulegen. Nach 5 Fehlversuchen 2 Minuten gesperrt (wie bei der PIN), Zwei-Faktor wie gewohnt.
pub fn login(c: &Connection, login: &str, secret: &str, code: Option<&str>, art: &str, pin_erlaubt: bool) -> Result<LoginOk, String> {
    let pin = art == "pin";
    let falsch = if pin { "Benutzername oder PIN falsch" } else { "Benutzername oder Passwort falsch" };
    if pin && !pin_erlaubt {
        return Err("Die Anmeldung mit PIN ist ausgeschaltet – bitte mit Passwort anmelden".into());
    }
    if secret.is_empty() {
        return Err(if pin { "Bitte PIN eingeben" } else { "Bitte Passwort eingeben" }.into());
    }
    let Some(id) = resolve_login(c, login) else {
        let _ = pw_hash("kontor-anmeldung", secret); // gleiche Wartezeit wie bei einer echten Person
        return Err(falsch.into());
    };
    let (pwh, pws, pinh, pins, locked): (Option<String>, Option<String>, String, String, Option<String>) = c
        .query_row("SELECT pw_hash, pw_salt, pin_hash, pin_salt, locked_until FROM users WHERE id = ?1", [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .map_err(|e| e.to_string())?;
    let now = chrono::Local::now();
    if let Some(l) = locked.and_then(|l| chrono::DateTime::parse_from_rfc3339(&l).ok()) {
        if l > now {
            let secs = (l.timestamp() - now.timestamp()).max(1);
            return Err(format!("Zu viele Fehlversuche – Anmeldung noch {secs} s gesperrt"));
        }
    }
    let (ok, passwort_fehlt, methode) = match (pin, &pwh, &pws) {
        (true, _, _) => (crate::users::pin_matches(&pins, &pinh, secret), false, "PIN"),
        (false, Some(h), Some(s)) => (pw_hash(s, secret) == *h, false, "Passwort"),
        _ => (crate::users::pin_matches(&pins, &pinh, secret), true, "PIN"),
    };
    if !ok {
        if login_failed(c, &id) {
            return Err(format!("{falsch} – zu viele Fehlversuche, Anmeldung 2 Minuten gesperrt"));
        }
        return Err(falsch.into());
    }
    if let Some(sec) = crate::security::totp_secret(c, &id) {
        match code {
            None => return Err("TOTP".into()),
            Some(k) if !crate::security::totp_check(&sec, k) => {
                login_failed(c, &id);
                return Err("Code aus der Authenticator-App stimmt nicht".into());
            }
            _ => {}
        }
    }
    let _ = c.execute("UPDATE users SET failed = 0, locked_until = NULL WHERE id = ?1", [&id]);
    verified(&id);
    Ok(LoginOk { id, passwort_fehlt, methode })
}

/* ── „Angemeldet bleiben“ ── */

/// Zuletzt bestätigte Anmeldung (Passwort, PIN, SSO, Windows Hello, Handy): nur für diese Person darf kurz danach
/// ein Token für „Angemeldet bleiben“ ausgestellt werden
static LETZTE: std::sync::Mutex<Option<(String, std::time::Instant)>> = std::sync::Mutex::new(None);

const VERIFIED_SECS: u64 = 120;

/// Nach „Passwort festlegen“ im Anmeldeschritt: die eben bestätigte Person bleibt bestätigt (nur dieselbe Person,
/// höchstens 15 Minuten nach der Anmeldung) – sonst ginge „Angemeldet bleiben“ bei langsamer Eingabe verloren
pub fn verified_refresh(user: &str) {
    let mut g = LETZTE.lock().unwrap_or_else(|e| e.into_inner());
    if matches!(&*g, Some((u, t)) if u == user && t.elapsed() < Duration::from_secs(900)) {
        *g = Some((user.to_string(), std::time::Instant::now()));
    }
}

pub fn verified(user: &str) {
    *LETZTE.lock().unwrap_or_else(|e| e.into_inner()) = Some((user.to_string(), std::time::Instant::now()));
}
fn take_verified(user: &str) -> bool {
    let mut g = LETZTE.lock().unwrap_or_else(|e| e.into_inner());
    let ok = matches!(&*g, Some((u, t)) if u == user && t.elapsed() < Duration::from_secs(VERIFIED_SECS));
    if ok {
        *g = None;
    }
    ok
}

/// Fingerabdruck der Zugangsdaten: ändern sich Passwort, PIN oder Zwei-Faktor, verfallen gemerkte Anmeldungen
fn cred_fp(c: &Connection, user: &str) -> Option<String> {
    let (a, b, t): (Option<String>, Option<String>, Option<String>) =
        c.query_row("SELECT pw_hash, pin_hash, totp_secret FROM users WHERE id = ?1 AND active = 1", [user], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    Some(sha_hex(&format!("{}|{}|{}", a.unwrap_or_default(), b.unwrap_or_default(), t.unwrap_or_default())))
}

/// Token für „Angemeldet bleiben“ ausstellen (nur direkt nach einer bestätigten Anmeldung dieser Person)
pub fn remember_issue(c: &Connection, user: &str, tage: i64) -> Result<String, String> {
    if tage <= 0 {
        return Err("„Angemeldet bleiben“ ist ausgeschaltet".into());
    }
    if !take_verified(user) {
        return Err("Anmeldung zuerst bestätigen".into());
    }
    let fp = cred_fp(c, user).ok_or("Benutzer nicht gefunden")?;
    let token = rand_hex(32);
    let now = chrono::Utc::now().timestamp();
    let _ = c.execute("DELETE FROM auth_remember WHERE expires < ?1", [now]);
    c.execute(
        "INSERT INTO auth_remember(token_hash, user_id, cred, created_at, expires) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![sha_hex(&token), user, fp, db::now(), now + tage.min(365) * 86_400],
    )
    .map_err(|e| e.to_string())?;
    // je Person höchstens 10 gemerkte Geräte – die ältesten fallen weg
    let _ = c.execute(
        "DELETE FROM auth_remember WHERE user_id = ?1 AND rowid NOT IN (SELECT rowid FROM auth_remember WHERE user_id = ?1 ORDER BY rowid DESC LIMIT 10)",
        [user],
    );
    Ok(token)
}

/// Gemerkte Anmeldung prüfen: gültig, nicht abgelaufen, Person aktiv, Zugangsdaten unverändert
pub fn remember_check(c: &Connection, token: &str, tage: i64) -> Option<String> {
    let h = sha_hex(token.trim());
    let (user, cred, exp, created): (String, String, i64, String) =
        c.query_row("SELECT user_id, cred, expires, created_at FROM auth_remember WHERE token_hash = ?1", [&h], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional().ok().flatten()?;
    let now = chrono::Utc::now().timestamp();
    // eine verkürzte Dauer in den Einstellungen gilt auch für schon gemerkte Anmeldungen
    let since = chrono::DateTime::parse_from_rfc3339(&created).map(|d| d.timestamp()).unwrap_or(0);
    if tage <= 0 || exp < now || since + tage * 86_400 < now || cred_fp(c, &user).as_deref() != Some(cred.as_str()) {
        let _ = c.execute("DELETE FROM auth_remember WHERE token_hash = ?1", [&h]);
        return None;
    }
    let _ = c.execute("UPDATE auth_remember SET used_at = ?2 WHERE token_hash = ?1", params![h, db::now()]);
    Some(user)
}

pub fn remember_forget(c: &Connection, token: &str) {
    let _ = c.execute("DELETE FROM auth_remember WHERE token_hash = ?1", [sha_hex(token.trim())]);
}

/* ── OpenID Connect ── */

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(20)).build()
}

/// Browser öffnen (Windows: Standard-Browser; Linux/macOS: xdg-open/open). Für automatisierte Tests kann
/// KONTOR_TEST_BROWSER=1 gesetzt werden: dann ruft Kontor die Adresse selbst auf (folgt Weiterleitungen).
pub fn open_browser(url: &str) -> Result<(), String> {
    if std::env::var("KONTOR_TEST_BROWSER").is_ok() {
        let u = url.to_string();
        std::thread::spawn(move || {
            let _ = agent().get(&u).call();
        });
        return Ok(());
    }
    #[cfg(windows)]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    r.map(|_| ()).map_err(|e| format!("Browser konnte nicht geöffnet werden: {e}"))
}

fn jwt_parts(t: &str) -> Result<(Value, Value, Vec<u8>, String), String> {
    let mut it = t.split('.');
    let (h, p, sig) = (it.next().ok_or("Token unvollständig")?, it.next().ok_or("Token unvollständig")?, it.next().ok_or("Token unvollständig")?);
    let dec = |x: &str| B64.decode(x.trim_end_matches('=')).map_err(|_| "Token nicht lesbar".to_string());
    let header: Value = serde_json::from_slice(&dec(h)?).map_err(|e| e.to_string())?;
    let payload: Value = serde_json::from_slice(&dec(p)?).map_err(|e| e.to_string())?;
    Ok((header, payload, dec(sig)?, format!("{h}.{p}")))
}

/// Signatur eines ID-Tokens mit dem passenden Schlüssel (JWKS) prüfen
pub fn verify_jwt(token: &str, jwks: &Value) -> Result<Value, String> {
    let (h, payload, sig, signed) = jwt_parts(token)?;
    let alg = h["alg"].as_str().unwrap_or("");
    let kid = h["kid"].as_str();
    let keys = jwks["keys"].as_array().ok_or("Schlüssel des Anbieters fehlen")?;
    let key = keys.iter().find(|k| kid.map(|i| k["kid"].as_str() == Some(i)).unwrap_or(true) && (k["alg"].as_str().map(|a| a == alg).unwrap_or(true))).ok_or("Passender Schlüssel nicht gefunden")?;
    let dec = |x: &Value| B64.decode(x.as_str().unwrap_or("").trim_end_matches('=')).map_err(|_| "Schlüssel nicht lesbar".to_string());
    match alg {
        "RS256" => {
            use rsa::{pkcs1v15::Signature, pkcs1v15::VerifyingKey, signature::Verifier, BigUint, RsaPublicKey};
            let pk = RsaPublicKey::new(BigUint::from_bytes_be(&dec(&key["n"])?), BigUint::from_bytes_be(&dec(&key["e"])?)).map_err(|e| e.to_string())?;
            let vk = VerifyingKey::<Sha256>::new(pk);
            let s = Signature::try_from(sig.as_slice()).map_err(|e| e.to_string())?;
            vk.verify(signed.as_bytes(), &s).map_err(|_| "Signatur des Anbieters ungültig".to_string())?;
        }
        "ES256" => {
            use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};
            let mut pt = vec![4u8];
            pt.extend(dec(&key["x"])?);
            pt.extend(dec(&key["y"])?);
            let vk = VerifyingKey::from_sec1_bytes(&pt).map_err(|e| e.to_string())?;
            let s = Signature::from_slice(&sig).map_err(|e| e.to_string())?;
            vk.verify(signed.as_bytes(), &s).map_err(|_| "Signatur des Anbieters ungültig".to_string())?;
        }
        _ => return Err(format!("Signaturverfahren {alg} nicht unterstützt")),
    }
    Ok(payload)
}

pub struct OidcCfg {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
}

/// Kompletter Anmeldeablauf; liefert {sub, email, name}
pub fn oidc_login(cfg: &OidcCfg) -> Result<Value, String> {
    let issuer = cfg.issuer.trim().trim_end_matches('/');
    if issuer.is_empty() || cfg.client_id.trim().is_empty() {
        return Err("Single Sign-On ist nicht eingerichtet".into());
    }
    let disc: Value = agent().get(&format!("{issuer}/.well-known/openid-configuration")).call().map_err(|e| format!("Anbieter nicht erreichbar: {e}"))?.into_json().map_err(|e| e.to_string())?;
    let (auth_ep, token_ep, jwks_uri) = (disc["authorization_endpoint"].as_str().ok_or("authorization_endpoint fehlt")?, disc["token_endpoint"].as_str().ok_or("token_endpoint fehlt")?, disc["jwks_uri"].as_str().ok_or("jwks_uri fehlt")?);
    // lokaler Rückkanal auf freiem Port
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("Port")?;
    let redirect = format!("http://127.0.0.1:{port}/anmeldung");
    let (state, nonce, verifier) = (rand_hex(16), rand_hex(16), rand_hex(32));
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    let mut u = url::Url::parse(auth_ep).map_err(|e| e.to_string())?;
    u.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", cfg.client_id.trim())
        .append_pair("redirect_uri", &redirect)
        .append_pair("scope", "openid email profile")
        .append_pair("state", &state)
        .append_pair("nonce", &nonce)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");
    open_browser(u.as_str())?;
    let started = std::time::Instant::now();
    let code = loop {
        if started.elapsed() > Duration::from_secs(180) {
            return Err("Zeitüberschreitung – Anmeldung im Browser nicht abgeschlossen".into());
        }
        let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(500)) else { continue };
        let q: std::collections::HashMap<String, String> = url::Url::parse(&format!("http://x{}", req.url())).map(|u| u.query_pairs().into_owned().collect()).unwrap_or_default();
        let page = |t: &str| tiny_http::Response::from_string(format!("<!doctype html><meta charset=utf-8><title>Kontor</title><body style=\"font:16px system-ui;display:grid;place-items:center;height:90vh;color:#101828\"><div><h2>{t}</h2><p>Sie können dieses Fenster schließen und zu Kontor zurückkehren.</p></div>")).with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html; charset=utf-8"[..]).unwrap());
        if let Some(e) = q.get("error") {
            let _ = req.respond(page("Anmeldung abgebrochen"));
            return Err(format!("Anbieter meldet: {}", q.get("error_description").unwrap_or(e)));
        }
        if q.get("state") != Some(&state) {
            let _ = req.respond(page("Ungültige Anfrage"));
            continue;
        }
        let _ = req.respond(page("Angemeldet ✓"));
        break q.get("code").cloned().ok_or("Code fehlt")?;
    };
    let mut form = vec![("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", redirect.as_str()), ("client_id", cfg.client_id.trim()), ("code_verifier", verifier.as_str())];
    if !cfg.client_secret.is_empty() {
        form.push(("client_secret", cfg.client_secret.as_str()));
    }
    let tok: Value = match agent().post(token_ep).send_form(&form) {
        Ok(r) => r.into_json().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(_, r)) => return Err(format!("Anbieter lehnt ab: {}", r.into_string().unwrap_or_default().chars().take(200).collect::<String>())),
        Err(e) => return Err(e.to_string()),
    };
    let idt = tok["id_token"].as_str().ok_or("Kein ID-Token erhalten")?;
    let jwks: Value = agent().get(jwks_uri).call().map_err(|e| e.to_string())?.into_json().map_err(|e| e.to_string())?;
    let p = verify_jwt(idt, &jwks)?;
    let now = chrono::Utc::now().timestamp();
    if p["iss"].as_str().map(|i| i.trim_end_matches('/')) != Some(issuer) && !issuer.contains("{tenantid}") {
        return Err("Token stammt nicht vom eingerichteten Anbieter".into());
    }
    let aud_ok = p["aud"].as_str() == Some(cfg.client_id.trim()) || p["aud"].as_array().map(|a| a.iter().any(|x| x.as_str() == Some(cfg.client_id.trim()))).unwrap_or(false);
    if !aud_ok {
        return Err("Token ist nicht für Kontor ausgestellt".into());
    }
    if p["exp"].as_i64().unwrap_or(0) < now - 60 {
        return Err("Token abgelaufen".into());
    }
    if p["nonce"].as_str() != Some(nonce.as_str()) {
        return Err("Token passt nicht zur Anfrage".into());
    }
    let email = p["email"].as_str().or(p["preferred_username"].as_str()).or(p["upn"].as_str()).unwrap_or("").to_lowercase();
    // nur eine E-Mail aus dem Feld „email“, die der Anbieter nicht als unbestätigt meldet, darf über das Profil zuordnen
    let bestaetigt = p["email"].is_string() && p["email_verified"].as_bool() != Some(false) && p["email_verified"].as_str() != Some("false");
    Ok(json!({ "sub": p["sub"], "email": email, "name": p["name"], "email_bestaetigt": bestaetigt }))
}

/* ── Windows Hello ── */

#[cfg(windows)]
pub fn hello_verify(hwnd: isize, message: &str) -> Result<(), String> {
    use windows::core::{factory, HSTRING};
    use windows::Foundation::IAsyncOperation;
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    let avail = UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.get()).map_err(|e| e.message().to_string())?;
    if avail != UserConsentVerifierAvailability::Available {
        return Err("Windows Hello ist auf diesem Gerät nicht eingerichtet".into());
    }
    let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>().map_err(|e| e.message().to_string())?;
    let op: IAsyncOperation<UserConsentVerificationResult> = unsafe { interop.RequestVerificationForWindowAsync(HWND(hwnd as _), &HSTRING::from(message)) }.map_err(|e| e.message().to_string())?;
    match op.get().map_err(|e| e.message().to_string())? {
        UserConsentVerificationResult::Verified => Ok(()),
        UserConsentVerificationResult::Canceled => Err("Abgebrochen".into()),
        _ => Err("Windows Hello hat die Person nicht bestätigt".into()),
    }
}
#[cfg(not(windows))]
pub fn hello_verify(_hwnd: isize, _message: &str) -> Result<(), String> {
    Err("Windows Hello gibt es nur unter Windows".into())
}

pub fn hello_set(c: &Connection, user: &str, on: bool) -> Result<(), String> {
    c.execute("UPDATE users SET hello = ?2 WHERE id = ?1", params![user, on as i64]).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Die Tests mit Anmeldung teilen sich die zuletzt bestätigte Person – nacheinander ausführen
    static SERIELL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn passwort_und_token() {
        let c = Connection::open_in_memory().unwrap();
        db::migrate(&c).unwrap();
        crate::users::seed(&c).unwrap();
        assert!(password_set(&c, "dh", "david@firma.at", Some("kurz")).is_err());
        password_set(&c, "dh", "David@Firma.at", Some("Sicher-Passwort-2026")).unwrap();
        assert_eq!(password_verify(&c, "david@firma.at", "Sicher-Passwort-2026", None).unwrap(), "dh");
        assert!(password_verify(&c, "david@firma.at", "falsch", None).is_err());
        assert!(password_set(&c, "lm", "DAVID@firma.at", None).is_err());
        assert_eq!(user_by_login(&c, "DAVID@FIRMA.AT").as_deref(), Some("dh"));
        // ES256-Token mit eigenem Schlüssel signieren und prüfen
        use p256::ecdsa::{signature::Signer, Signature, SigningKey};
        let sk = SigningKey::random(&mut OsRng);
        let pt = sk.verifying_key().to_encoded_point(false);
        let jwks = json!({ "keys": [{ "kty": "EC", "kid": "k1", "alg": "ES256", "x": B64.encode(pt.x().unwrap()), "y": B64.encode(pt.y().unwrap()) }] });
        let h = B64.encode(br#"{"alg":"ES256","kid":"k1"}"#);
        let p = B64.encode(br#"{"sub":"1","email":"a@b.at"}"#);
        let sig: Signature = sk.sign(format!("{h}.{p}").as_bytes());
        let t = format!("{h}.{p}.{}", B64.encode(sig.to_bytes()));
        assert_eq!(verify_jwt(&t, &jwks).unwrap()["email"], "a@b.at");
        let bad = format!("{h}.{}.{}", B64.encode(br#"{"sub":"2"}"#), B64.encode(sig.to_bytes()));
        assert!(verify_jwt(&bad, &jwks).is_err());
    }

    #[test]
    fn benutzernamen_vorschlag() {
        assert_eq!(login_slug("Lena", "Moser"), "lena.moser");
        assert_eq!(login_slug("Jürgen", "Größ-Ölz"), "juergen.groess.oelz");
        assert_eq!(login_slug(" Anna Maria ", "de la Cruz"), "anna.maria.de.la.cruz");
        assert_eq!(login_slug("Đorđe", "Šimić"), "dorde.simic");
        assert_eq!(login_slug("Mo", ""), "mo");
    }

    #[test]
    fn anmeldung_mit_benutzername() {
        let _g = SERIELL.lock().unwrap_or_else(|e| e.into_inner());
        let c = Connection::open_in_memory().unwrap();
        db::migrate(&c).unwrap();
        crate::users::seed(&c).unwrap();
        // jede Person bekommt einen Benutzernamen; Namensgleichheit wird über die Personalnummer aufgelöst
        let p = json!({ "vorname": "Lena", "nachname": "Moser", "email": "Lena.M@firma.at" });
        let id2 = crate::users::save(&c, &crate::users::User { name: "Lena Moser".into(), role: "kasse".into(), active: true, profile: p, ..Default::default() }, Some("4711")).unwrap();
        assert_eq!(ensure_logins(&c).unwrap(), 4);
        assert_eq!(ensure_logins(&c).unwrap(), 0, "bestehende Benutzernamen bleiben");
        let login_of = |id: &str| c.query_row("SELECT login FROM users WHERE id = ?1", [id], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(login_of("lm"), "lena.moser");
        assert_eq!(login_of("dh"), "david.huber");
        assert_eq!(login_of(&id2), "lena.moser1004");
        // Auflösung: Benutzername, E-Mail, Personalnummer, eindeutiger Name – mehrdeutiger Name zählt nicht
        assert_eq!(resolve_login(&c, "  David.Huber ").as_deref(), Some("dh"));
        assert_eq!(resolve_login(&c, "lena.m@FIRMA.at").as_deref(), Some(id2.as_str()));
        assert_eq!(resolve_login(&c, "1003").as_deref(), Some("ms"));
        assert_eq!(resolve_login(&c, "miriam  steiner").as_deref(), Some("ms"));
        assert_eq!(resolve_login(&c, "lena moser"), None);
        assert_eq!(resolve_login(&c, ""), None);
        // Single Sign-On: Benutzername oder bestätigte E-Mail – nie Personalnummer oder Name
        assert_eq!(sso_resolve(&c, "David.Huber", false).as_deref(), Some("dh"));
        assert_eq!(sso_resolve(&c, "1002", true), None);
        assert_eq!(sso_resolve(&c, "miriam steiner", true), None);
        assert_eq!(sso_resolve(&c, "lena.m@firma.at", true).as_deref(), Some(id2.as_str()));
        assert_eq!(sso_resolve(&c, "lena.m@firma.at", false), None, "unbestätigte E-Mail");
        // ohne Passwort gilt die PIN im Passwortfeld – mit Hinweis, ein Passwort festzulegen
        let ok = login(&c, "david.huber", "2222", None, "passwort", true).unwrap();
        assert_eq!((ok.id.as_str(), ok.passwort_fehlt, ok.methode), ("dh", true, "PIN"));
        assert!(login(&c, "david.huber", "", None, "passwort", true).is_err());
        assert_eq!(login(&c, "unbekannt", "2222", None, "passwort", true).err().unwrap(), "Benutzername oder Passwort falsch");
        // mit Passwort: nur noch das Passwort im Passwortfeld, die PIN über die PIN-Anmeldung
        password_set(&c, "dh", "david.huber", Some("Sicher-Passwort-2026")).unwrap();
        assert!(login(&c, "david.huber", "2222", None, "passwort", true).is_err());
        let ok = login(&c, "1002", "Sicher-Passwort-2026", None, "passwort", true).unwrap();
        assert_eq!((ok.passwort_fehlt, ok.methode), (false, "Passwort"));
        assert_eq!(login(&c, "david.huber", "2222", None, "pin", true).unwrap().methode, "PIN");
        assert!(login(&c, "david.huber", "2222", None, "pin", false).unwrap_err().contains("ausgeschaltet"));
        // Sperre nach 5 Fehlversuchen – auch das richtige Passwort hilft dann 2 Minuten nicht
        for _ in 0..4 {
            assert_eq!(login(&c, "david.huber", "falsch-12345", None, "passwort", true).err().unwrap(), "Benutzername oder Passwort falsch");
        }
        assert!(login(&c, "david.huber", "falsch-12345", None, "passwort", true).unwrap_err().contains("gesperrt"));
        assert!(login(&c, "david.huber", "Sicher-Passwort-2026", None, "passwort", true).unwrap_err().contains("gesperrt"));
        c.execute("UPDATE users SET locked_until = NULL", []).unwrap();
        // Zwei-Faktor: ohne Code „TOTP“, falscher Code abgelehnt
        c.execute("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP' WHERE id = 'ms'", []).unwrap();
        assert_eq!(login(&c, "miriam.steiner", "3333", None, "passwort", true).err().unwrap(), "TOTP");
        assert!(login(&c, "miriam.steiner", "3333", Some("000000"), "passwort", true).is_err());
    }

    #[test]
    fn angemeldet_bleiben() {
        let _g = SERIELL.lock().unwrap_or_else(|e| e.into_inner());
        let c = Connection::open_in_memory().unwrap();
        db::migrate(&c).unwrap();
        crate::users::seed(&c).unwrap();
        ensure_logins(&c).unwrap();
        // nur direkt nach einer bestätigten Anmeldung dieser Person
        *LETZTE.lock().unwrap() = None;
        verified_refresh("dh");
        assert!(LETZTE.lock().unwrap().is_none(), "ohne Anmeldung keine Bestätigung");
        assert!(remember_issue(&c, "dh", 30).is_err());
        login(&c, "david.huber", "2222", None, "passwort", true).unwrap();
        assert!(remember_issue(&c, "lm", 30).is_err(), "andere Person");
        login(&c, "david.huber", "2222", None, "passwort", true).unwrap();
        assert!(remember_issue(&c, "dh", 0).is_err(), "ausgeschaltet");
        let t = remember_issue(&c, "dh", 30).unwrap();
        assert!(remember_issue(&c, "dh", 30).is_err(), "nur einmal je Anmeldung");
        assert_eq!(remember_check(&c, &t, 30).as_deref(), Some("dh"));
        assert_eq!(remember_check(&c, "falsch", 30), None);
        // Einstellung auf 0 Tage: gemerkte Anmeldungen verfallen
        assert_eq!(remember_check(&c, &t, 0), None);
        assert_eq!(remember_check(&c, &t, 30), None, "gelöscht");
        // PIN-Änderung macht gemerkte Anmeldungen ungültig
        verified("dh");
        let t2 = remember_issue(&c, "dh", 30).unwrap();
        assert!(remember_check(&c, &t2, 30).is_some());
        crate::users::save(&c, &crate::users::get(&c, "dh").unwrap(), Some("5678")).unwrap();
        assert_eq!(remember_check(&c, &t2, 30), None);
        // abgelaufen und abgemeldet
        verified("dh");
        let t3 = remember_issue(&c, "dh", 30).unwrap();
        c.execute("UPDATE auth_remember SET expires = 1", []).unwrap();
        assert_eq!(remember_check(&c, &t3, 30), None);
        verified("dh");
        let t4 = remember_issue(&c, "dh", 30).unwrap();
        remember_forget(&c, &t4);
        assert_eq!(remember_check(&c, &t4, 30), None);
        // deaktivierte Person: ungültig
        verified("lm");
        let t5 = remember_issue(&c, "lm", 30).unwrap();
        crate::users::deactivate(&c, "lm").unwrap();
        assert_eq!(remember_check(&c, &t5, 30), None);
        // höchstens 10 je Person
        for _ in 0..12 {
            verified("ms");
            remember_issue(&c, "ms", 30).unwrap();
        }
        assert_eq!(c.query_row("SELECT COUNT(*) FROM auth_remember WHERE user_id = 'ms'", [], |r| r.get::<_, i64>(0)).unwrap(), 10);
    }
}
