#!/usr/bin/env node
// TradingGuard — risk and discipline tool for MetaTrader 4
// Copyright (C) 2026 Mohammadreza Tavakoli — https://itavakoli.com/
//
// This program is free software: you may redistribute it and/or
// modify it under the terms of the GNU Affero General Public License,
// version 3 or (at your option) any later version.
//
// It is published in the hope that it will be useful, but
// WITHOUT ANY WARRANTY — not even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. Details in
// the GNU Affero General Public License: <https://www.gnu.org/licenses/>.
//
// NOT INVESTMENT ADVICE. Trading leveraged products can lead to total
// loss. This tool enforces rules, it makes no market decision
// and takes no responsibility for trading results.
// Mamal-Trading Cockpit — lokaler Server (Node, zero-dependency).
// Reads the live state + the journal that the MT4 EA writes into MQL4/Files,
// and serves a live dashboard from it (calendar, weaknesses, day details). DLL-free.
// v0.38: multi-account — the EA drops one signpost per login (mamal_files_<login>.txt)
// into the Common folder; from these the server offers an account switcher (?acct=...).
'use strict';
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { exec } = require('child_process');
const auth  = require('./auth');

// v0.72: .env.local einlesen, falls vorhanden. Grund ist kein Komfort, sondern ein Fehler,
// der sonst jedes Mal wiederkommt: die Startzeile mit vorangestellten Variablen
// (VAR=wert node server.js) ist Bash-Syntax und scheitert in PowerShell, genau wie "&&"
// in PowerShell 5.1. Mit dieser Datei lautet der Start ueberall nur noch `node server.js`.
// Bereits gesetzte Variablen gewinnen — eine echte Umgebung sticht die Datei.
// Nur MAMAL_*: in der Datei steht auch das Klartext-Passwort fuer den Menschen, und das
// hat in der Prozessumgebung nichts verloren.
(function loadEnvLocal() {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, '.env.local'), 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i < 1) continue;
      const k = s.slice(0, i).trim();
      if (!k.startsWith('MAMAL_') || process.env[k] !== undefined) continue;
      process.env[k] = s.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* keine Datei -> nichts zu tun */ }
})();

// ── v0.75: EINE Versionsquelle fuer das Cockpit ─────────────────────────────
// Der EA hat seit jeher EA_VER und schreibt die Nummer in Log UND Zustands-JSON; die
// Fusszeile des Dashboards zeigt sie als "EA v...". Das Cockpit hatte nichts davon: seine
// Version stand ausschliesslich in Kommentaren, und package.json lief drei Nummern
// hinterher. Damit war die eine Frage, die eine Prop-Firma im Streitfall stellt — welcher
// Stand lief an Tag X auf dem Konto? — fuer die Haelfte des Werkzeugs nicht beantwortbar.
// Diese Konstante ist ab hier die einzige Quelle. Sie geht in die Startausgabe, in /state
// und von dort in die Fusszeile. Beim Hochzaehlen NUR hier anfassen — package.json traegt
// dieselbe Nummer, und cockpit/vercheck.py haelt beide zusammen.
const SRV_VER = '0.97';

// PORT ohne Praefix ist die Konvention der PaaS-Anbieter (Railway, Heroku, Fly) — sie geben
// den Port vor. MAMAL_PORT hat Vorrang, damit lokal nichts kippt.
const PORT = Number(process.env.MAMAL_PORT || process.env.PORT) || 8730;

// ── v0.70: Anmeldung und Erreichbarkeit ────────────────────────────────────────────────
// Standard bleibt 127.0.0.1. Wer nichts konfiguriert, aendert nichts und bleibt dicht.
// Sobald MAMAL_BIND auf etwas anderes zeigt, greift weiter unten ein Start-Riegel:
// ohne Passwort, ohne erlaubten Hostnamen und ohne TLS faehrt der Server gar nicht hoch.
const BIND = process.env.MAMAL_BIND || '127.0.0.1';
const IS_LOCAL_BIND = /^(127\.0\.0\.1|::1|localhost)$/i.test(BIND);
// Zusaetzlich zugelassene Host-Header. Der DNS-Rebinding-Schutz bleibt dabei bestehen:
// alles, was weder localhost noch hier gelistet ist, wird abgewiesen.
const EXTRA_HOSTS = (process.env.MAMAL_HOSTS || '').split(',')
  .map(s => s.trim().toLowerCase()).filter(Boolean);
const TLS_CERT = process.env.MAMAL_TLS_CERT || '';
const TLS_KEY  = process.env.MAMAL_TLS_KEY  || '';
const USE_TLS  = !!(TLS_CERT && TLS_KEY);
// Hinter einem Anbieter, der TLS selbst beendet (Railway, Fly, ein Reverse Proxy), ist die
// Strecke zum Browser verschluesselt, obwohl dieser Prozess nur HTTP spricht. Dann ist die
// TLS-Forderung des Riegels erfuellt — und das Sitzungs-Cookie MUSS trotzdem Secure sein,
// weil der Browser die Verbindung als HTTPS sieht.
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.MAMAL_TRUST_PROXY || '');
const SECURE_COOKIE = USE_TLS || TRUST_PROXY;
const SCHEME = (USE_TLS || TRUST_PROXY) ? 'https' : 'http';

// Passwort setzen: `node server.js --set-password`. Bewusst keine Eingabe per Argument
// oder Umgebungsvariable — beides landet in der Shell-Historie bzw. in der Prozessliste.
function askHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    const wasRaw = !!stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    else process.stdout.write('(Achtung: keine TTY — die Eingabe ist sichtbar) ');
    stdin.resume(); stdin.setEncoding('utf8');
    let buf = '';
    const onData = (chunk) => {
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i];
        if (c === '\r' || c === '\n' || c === '\u0004') {
          // Den Rest des Blocks zurueckgeben. Ohne das geht die zweite Eingabe verloren,
          //   sobald beide Zeilen in EINEM Block ankommen — beim Einfuegen und bei jeder
          //   Pipe. Bei \r\n die Zeilenschaltung mit ueberspringen, sonst liest der
          //   naechste Aufruf sofort eine leere Zeile.
          let j = i + 1;
          if (c === '\r' && chunk[j] === '\n') j++;
          const rest = chunk.slice(j);
          if (stdin.isTTY) stdin.setRawMode(wasRaw);
          stdin.removeListener('data', onData);
          if (rest.length) stdin.unshift(rest);
          stdin.pause();
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }      // Ctrl-C
        if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); continue; }     // Backspace
        buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

if (process.argv.includes('--set-password')) {
  // --env gibt die Geheimnisse aus, statt sie in eine Datei zu schreiben: fuer Container,
  //   deren Dateisystem beim naechsten Deploy wieder leer ist (Railway, Docker, Fly).
  const asEnv = process.argv.includes('--env');
  (async () => {
    const pw = await askHidden('Neues Cockpit-Passwort (min. 10 Zeichen): ');
    const again = await askHidden('Wiederholen: ');
    if (pw !== again) { console.error('\n  Passwoerter stimmen nicht ueberein.\n'); process.exit(1); }
    try {
      if (asEnv) {
        const lines = auth.envForPassword(pw);
        console.log('\n  Diese vier Variablen beim Dienst hinterlegen:\n');
        for (const l of lines) console.log('    ' + l);
        console.log('\n  Sie enthalten KEIN Passwort im Klartext, nur Hash, Salt und Schluessel.');
        console.log('  Trotzdem geheim halten: wer den Sitzungsschluessel hat, faelscht Sitzungen.\n');
      } else {
        auth.setPassword(pw);
        console.log('\n  Passwort gesetzt: ' + auth.CONFIG);
        console.log('  Alle offenen Sitzungen sind damit abgemeldet.\n');
      }
    } catch (e) { console.error('\n  ' + e.message + '\n'); process.exit(1); }
    process.exit(0);
  })();
  return;   // CommonJS: Modul laeuft in einer Funktion, top-level return ist zulaessig
}

// Passwort pruefen: `node server.js --check-password [--hash <h> --salt <s>]`
//
// WARUM DAS EXISTIERT: ein 401 vom Hoster hat zwei voellig verschiedene Ursachen — das Passwort
// ist ein anderes, ODER Hash/Salt sind auf dem Weg in die Weboberflaeche verbogen worden. Von
// aussen sehen beide identisch aus, und ohne dieses Kommando kann man sie nur auseinanderhalten,
// indem man das Passwort irgendwo hinschreibt. Hier wird es verdeckt abgefragt, einmal gerechnet
// und nur Ja oder Nein ausgegeben. Hash und Salt duerfen als Argument kommen: sie sind Pruefwerte,
// kein Passwort, und stehen beim Hoster ohnehin offen in der Variablenliste.
if (process.argv.includes('--check-password')) {
  const argv = process.argv;
  const pick = (n) => { const i = argv.indexOf(n); const v = i >= 0 ? argv[i + 1] : ''; return (v && !v.startsWith('--')) ? v : ''; };
  let hash = pick('--hash'), salt = pick('--salt'), src = 'Argument';
  if (!hash || !salt) {
    const c = auth.readConfig();
    if (!c || !c.passHash || !c.passSalt) {
      console.error('\n  Kein Hash zum Vergleichen. Entweder --hash <h> --salt <s> mitgeben');
      console.error('  (beides steht beim Hoster als MAMAL_PASS_HASH / MAMAL_PASS_SALT),');
      console.error('  oder hier lokal erst `node server.js --set-password` laufen lassen.\n');
      process.exit(1);
    }
    hash = c.passHash; salt = c.passSalt; src = c.fromEnv ? 'Umgebungsvariablen' : auth.CONFIG;
  }
  (async () => {
    const pw = await askHidden('Passwort zum Pruefen: ');
    const ok = auth.matchesHash(pw, hash, salt);
    console.log('\n  Geprueft gegen: ' + src);
    if (ok) console.log('  PASST. Dieses Passwort gehoert zu diesem Hash.\n');
    else    console.log('  PASST NICHT. Dieser Hash gehoert zu einem anderen Passwort.\n');
    process.exit(ok ? 0 : 2);
  })();
  return;
}

// §07-fix: the default path was hard-wired to macOS/Wine (and used $HOME, which does not exist that way on Windows).
// v0.37-fix: determine the folder DYNAMICALLY instead of once at startup (otherwise the server points
// permanently at a wrong/empty folder when node starts before the EA or several terminals are running).
// v0.38-fix (Verify): short-lived cache — the dashboard polls every 1.5s and every /state call
// otherwise triggered several directory scans + file reads (expensive on OneDrive/AV-scanned paths).
function memo(fn, ttlMs) {
  let t = 0, v = null;
  return () => { const now = Date.now(); if (now - t < ttlMs && v !== null) return v; v = fn(); t = now; return v; };
}
const winAllFilesDirs = memo(() => {
  const base = path.join(process.env.APPDATA || '', 'MetaQuotes', 'Terminal');
  try {
    return fs.readdirSync(base)
      .map(h => path.join(base, h, 'MQL4', 'Files'))
      .filter(p => fs.existsSync(p));
  } catch (e) { return []; }   // base folder missing -> no candidates
}, 1500);
function commonFilesDir() {
  return path.join(process.env.APPDATA || '', 'MetaQuotes', 'Terminal', 'Common', 'Files');
}
// v0.37: Legacy-Wegweiser (ein Terminal). v0.38: zusaetzlich pro Konto mamal_files_<login>.txt.
function beaconFilesDir() {
  try {
    const p = fs.readFileSync(path.join(commonFilesDir(), 'mamal_files.txt'), 'latin1').trim();
    if (p && fs.existsSync(p)) return p;
  } catch (e) { /* kein Wegweiser -> ignorieren */ }
  return '';
}
const accountBeacons = memo(() => {
  const out = [];
  try {
    for (const f of fs.readdirSync(commonFilesDir())) {
      const m = f.match(/^mamal_files_(\d+)\.txt$/);
      if (!m) continue;
      try {
        const p = fs.readFileSync(path.join(commonFilesDir(), f), 'latin1').trim();
        if (p && fs.existsSync(p)) out.push({ account: m[1], dir: p });
      } catch (e) { /* einzelner kaputter Wegweiser -> ueberspringen */ }
    }
  } catch (e) { /* Common fehlt -> leer */ }
  return out;
}, 1500);
// v0.71 Relay: im Container gibt es kein MT4 und keine Wegweiser im Common-Ordner. Statt
// dessen fuellt /ingest ein Verzeichnis je Konto unter MAMAL_FILES_ROOT. Von da an laeuft
// alles unveraendert weiter — fuer den Rest des Servers sieht es aus wie ein MQL4-Ordner.
function allFilesDirs() {
  const root = process.env.MAMAL_FILES_ROOT;
  if (root) {
    try {
      return fs.readdirSync(root, { withFileTypes: true })
               .filter(d => d.isDirectory()).map(d => path.join(root, d.name));
    } catch (e) { return []; }
  }
  if (process.env.MAMAL_FILES) return [process.env.MAMAL_FILES];
  if (process.platform === 'win32') {
    const dirs = winAllFilesDirs();
    for (const b of accountBeacons()) if (!dirs.includes(b.dir)) dirs.unshift(b.dir);
    const b = beaconFilesDir();
    if (b && !dirs.includes(b)) dirs.unshift(b);   // echter Live-Ordner zuerst
    return dirs;
  }
  const d = path.join(
    process.env.HOME || '',
    'Library/Application Support/net.metaquotes.wine.metatrader4',
    'drive_c/Program Files (x86)/MetaTrader 4/MQL4/Files'
  );
  return fs.existsSync(d) ? [d] : [];
}
// Active terminal WITHOUT an account given: override -> freshest cockpit.json.
// v0.38-fix (Verify): the legacy signpost has NO priority any more — with two terminals writing live,
// the last writer used to win in turn and the display jumped back and forth between the accounts.
// (Portable mode stays covered: the beacon folders sit in allFilesDirs.)
function currentFiles() {
  // MAMAL_FILES_ROOT absichtlich NICHT kurzschliessen: dort liegen mehrere Konten, und es
  // soll dieselbe Frischeregel gelten wie lokal — der juengste Zustand gewinnt.
  if (process.env.MAMAL_FILES && !process.env.MAMAL_FILES_ROOT) return process.env.MAMAL_FILES;
  const dirs = allFilesDirs();
  if (!dirs.length) return '';
  let best = dirs[0], bestM = -1;
  for (const d of dirs) {
    let m = 0;
    try { m = fs.statSync(path.join(d, 'mamal_cockpit.json')).mtimeMs; } catch (e) { m = 0; }
    if (m > bestM) { bestM = m; best = d; }
  }
  return best;
}
// v0.38: folder for a SPECIFIC account: account signpost (verified) -> cockpit.json content -> empty.
function dirForAccount(acct) {
  if (!acct) return currentFiles();
  const hit = accountBeacons().find(x => x.account === String(acct));
  if (hit) {
    // v0.38-fix (Verify): catch a stale beacon — after a login change in the same terminal the
    // old signpost points at a folder whose cockpit.json meanwhile belongs to a DIFFERENT account.
    try {
      const s = JSON.parse(fs.readFileSync(path.join(hit.dir, 'mamal_cockpit.json'), 'latin1'));
      if (String(s.account) === String(acct)) return hit.dir;
    } catch (e) { /* JSON fehlt/kaputt -> unten weitersuchen */ }
  }
  for (const d of allFilesDirs()) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(d, 'mamal_cockpit.json'), 'latin1'));
      if (String(s.account) === String(acct)) return d;
    } catch (e) { /* kein/kaputtes JSON -> weiter */ }
  }
  return '';
}
// v0.38: list of all known accounts (for the switcher) — freshest first.
function accountsList() {
  const seen = new Map();
  const add = (dir) => {
    try {
      const f = path.join(dir, 'mamal_cockpit.json');
      const s = JSON.parse(fs.readFileSync(f, 'latin1'));
      const acct = String(s.account || '');
      if (!acct) return;
      const age = Math.round(Date.now() - fs.statSync(f).mtimeMs);
      const prev = seen.get(acct);
      if (!prev || age < prev.ageMs)
        seen.set(acct, { account: acct, ageMs: age, equity: s.equity, ccy: s.ccy || '', symbol: s.symbol || '', status: s.status || '', profile: s.profile || '',
                         // v0.39: Felder fuers Multi-Konto-Grid (Puffer/Ampel pro Karte)
                         statusColor: s.statusColor || '', dailyDD: s.dailyDD, dailyLimit: s.dailyLimit, totalDD: s.totalDD, maxLoss: s.maxLoss,
                         dayBase: s.dayBase, initBal: s.initBal, v: s.v || '' });
    } catch (e) { /* Ordner ohne cockpit.json -> ignorieren */ }
  };
  for (const b of accountBeacons()) add(b.dir);
  for (const d of allFilesDirs()) add(d);
  // v0.48-fix: accounts that only exist in the journal any more (e.g. the old account in the same terminal — the
  // cockpit.json was overwritten by the new login) are additionally listed as "offline".
  // Without that no switcher appeared, and the metrics mixed both accounts.
  try {
    for (const d of allFilesDirs()) {
      const jf = path.join(d, 'MamalTrading_Journal.csv');
      let raw = '';
      try { raw = fs.readFileSync(jf, 'latin1'); } catch (e) { continue; }
      for (const line of raw.split(/\r?\n/)) {
        const c = line.split(';');
        if (c.length < 17) continue;
        const acct = (c[2] || '').trim();
        if (!/^\d+$/.test(acct) || seen.has(acct)) continue;
        seen.set(acct, { account: acct, ageMs: 9e9, equity: null, ccy: '', symbol: '',
                         status: 'nur Historie', statusColor: '', profile: '', v: '', historic: true });
      }
    }
  } catch (e) { /* Historie ist Komfort, kein Muss */ }
  const hidden = readHidden();
  return [...seen.values()]
    .filter(a => !hidden[a.account] || a.ageMs < LIVE_MS)   // liefert es wieder, ist es wieder da
    .sort((a, b) => a.ageMs - b.ageMs);
}
// ── v0.72: Konten vergessen ────────────────────────────────────────────────────────────
// Eine abgelaufene Challenge bleibt sonst fuer immer im Umschalter stehen. Zwei Faelle, und
// sie sind NICHT dasselbe:
//
//   Relay (MAMAL_FILES_ROOT): je Konto ein eigener Ordner, den dieser Server selbst angelegt
//     hat. Der darf wirklich weg, samt Equity-Reihe.
//   Lokal: die Ordner sind die MQL4/Files-Verzeichnisse LAUFENDER MetaTrader-Terminals. Dort
//     etwas zu loeschen hiesse, dem EA unter den Haenden aufzuraeumen — Journal, Zustand,
//     Sperrvermerk. Lokal wird deshalb nur ausgeblendet, nie geloescht.
//
// Dazu kommen Konten, die es gar nicht mehr als Ordner gibt, sondern nur noch als Zeilen im
// Journal eines anderen Kontos (nach einem Login-Wechsel im selben Terminal). Die kann man
// nicht loeschen, nur ausblenden — fuer sie ist diese Liste da.
// ── v0.73: Befehlswarteschlange und Quittungen ─────────────────────────────────────────
const CMDQ_FILE = 'mamal_cmdq.txt';
const ACK_FILE  = 'mamal_ack.csv';
// Der Katalog. sym = braucht ein Symbol, arg = braucht ein Argument (und wie es heisst),
// opens = eroeffnet eine Position, erhoeht also Risiko.
//
// Der Kanal kann KEINE REGEL LOCKERN — das ist eine zugesagte Eigenschaft und kein Zufall.
// Eroeffnen ist davon unberuehrt: eine Order aus dem Browser laeuft durch dieselbe Funktion
// wie ein Klick aufs Panel, mit denselben neunzehn Pruefungen davor. Was dort abgelehnt wird,
// wird auch von hier abgelehnt, mit demselben Grund.
// Scharflege-Schluessel -> Befehls-ID. Gegen den Doppel-POST: zwei Seiten, zwei Tabs oder
// ein abgespielter Request ergeben EINE Order statt zwei. Nur im Speicher und absichtlich -
// nach einem Neustart des Servers ist nichts mehr scharf, was vorher scharf war.
const cmdKeys = new Map();
const CMD_KEY_TTL_MS = 120000;   // so lange wie InpCmdMaxAgeSec im EA (:131)
const OPEN_MAX_ARM_MS = 15000;   // nur fuer buy/sell: hoechstalter der Absicht

const CMDS = {
  endday:   { sym: false, arg: '', was: 'Selbstsperre bis Server-Mitternacht' },
  flat:     { sym: false, arg: '', was: 'alle Positionen schliessen' },
  closesym: { sym: true,  arg: '', was: 'alle Positionen dieses Symbols schliessen' },
  half:     { sym: true,  arg: '', was: 'die Haelfte schliessen' },
  be:       { sym: true,  arg: '', was: 'Stop auf Einstand ziehen' },
  close:    { sym: true,  arg: 'ein Ticket', was: 'ein Ticket schliessen' },
  buy:      { sym: true,  arg: 'einen Stop-Preis', opens: true, was: 'kaufen' },
  sell:     { sym: true,  arg: 'einen Stop-Preis', opens: true, was: 'verkaufen' },
};

function appendCmd(dir, id, cmd, sym, a1, a2) {
  const line = [id, cmd, sym, a1, a2, Math.floor(Date.now() / 1000)].join('|') + '\r\n';
  // latin1 wie alles andere, was zwischen Server und EA liegt: MQL4 liest FILE_ANSI.
  fs.appendFileSync(path.join(dir, CMDQ_FILE), line, 'latin1');
}

// Quittungen: id;status;ticket;preis;text;srvzeit;symbol — nur der EA schreibt sie.
function readAck(dir, id) {
  let raw = '';
  try { raw = fs.readFileSync(path.join(dir, ACK_FILE), 'latin1'); } catch (e) { /* noch keine */ }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {      // die juengste Quittung gewinnt
    const c = lines[i].split(';');
    if (c[0] !== id) continue;
    return { status: c[1] || '?', ticket: Number(c[2]) || 0, price: Number(c[3]) || 0,
             info: c[4] || '', at: c[5] || '', symbol: c[6] || '' };
  }
  // Keine Quittung: steht er noch in der Warteschlange, wartet er aufs Terminal.
  let q = '';
  try { q = fs.readFileSync(path.join(dir, CMDQ_FILE), 'latin1'); } catch (e) { /* keine */ }
  return { status: q.indexOf(id + '|') >= 0 ? 'pending' : 'unknown', ticket: 0, price: 0, info: '', at: '' };
}

// Aufraeumen: quittierte und alte Zeilen aus der Warteschlange nehmen. Der EA loescht nie —
// er vermerkt nur, was er erledigt hat — also muss es hier passieren, und zwar unteilbar,
// damit der EA nie eine halbe Datei liest.
//
// DAS WETTRENNEN, UM DAS ES HIER GEHT: zwischen dem Lesen und dem Umbenennen kann appendCmd
// eine Zeile anhaengen. Die stuende dann in der alten Datei, die gerade ersetzt wird — der
// Befehl waere lautlos verschwunden, und zwar genau die Sorte Verlust, gegen die diese ganze
// Warteschlange gebaut ist. Anhaengen aendert die Laenge der Datei; ist sie beim zweiten
// Hinsehen eine andere, wird dieser Durchgang verworfen. In dreissig Sekunden ist wieder einer.
function sweepCmdQueue(dir) {
  const qf = path.join(dir, CMDQ_FILE);
  let raw = '', lenBefore = 0;
  try { lenBefore = fs.statSync(qf).size; raw = fs.readFileSync(qf, 'latin1'); } catch (e) { return; }

  // Quittierte IDs exakt vergleichen, nicht als Teilstring: ein Treffer irgendwo in einer
  //   Begruendung wuerde einen Befehl aus der Warteschlange werfen, den niemand quittiert hat.
  const acked = new Set();
  try {
    for (const l of fs.readFileSync(path.join(dir, ACK_FILE), 'latin1').split(/\r?\n/)) {
      const i = l.indexOf(';');
      if (i > 0) acked.add(l.slice(0, i));
    }
  } catch (e) { /* noch keine Quittungen */ }

  const cutoff = Math.floor(Date.now() / 1000) - 15 * 60;
  const lines = raw.split(/\r?\n/).filter(x => x.length > 2);
  const keep = lines.filter(l => {
    const c = l.split('|');
    if (c.length < 6) return false;
    if (acked.has(c[0])) return false;                          // quittiert
    return (Number(c[5]) || 0) >= cutoff;                       // und nicht uralt
  });
  if (keep.length === lines.length) return;                     // nichts zu tun

  let lenNow = 0;
  try { lenNow = fs.statSync(qf).size; } catch (e) { return; }
  if (lenNow !== lenBefore) return;                             // jemand hat angehaengt — naechste Runde

  const tmp = qf + '.neu.' + process.pid;
  fs.writeFileSync(tmp, keep.length ? keep.join('\r\n') + '\r\n' : '', 'latin1');
  fs.renameSync(tmp, qf);
}

// ============================================================================
// v0.88: Der Plan-Haken. Je Ticket EIN Wort: war dieser Trade nach Plan oder nicht.
//   Gefragt wird im EINSTIEG und nicht nach dem Schluss -- nach dem Schluss faerbt
//   das Ergebnis die Erinnerung, und ein Gewinn fuehlt sich fast immer nach Plan an.
//   Die Haken liegen im Datenordner des Cockpits und NICHT im Journal: das Journal
//   gehoert dem EA, und was er schreibt, soll niemand sonst anfassen.
const TAG_FILE = (acct) => path.join(DATA_DIR, 'tags_' + String(acct).replace(/\D/g, '') + '.json');
const TAG_MAX  = 3000;                       // genug fuer Jahre; danach fallen die aeltesten
function readTags(acct) {
  if (!acct) return {};
  try { const o = JSON.parse(fs.readFileSync(TAG_FILE(acct), 'utf8')); return (o && typeof o === 'object') ? o : {}; }
  catch (e) { return {}; }                   // keine Datei = noch kein Haken, kein Fehler
}
function writeTags(acct, o) {
  const k = Object.keys(o);
  if (k.length > TAG_MAX) {                  // aelteste zuerst weg, gemessen am Zeitpunkt
    k.sort((a, b) => (o[a].t || 0) - (o[b].t || 0));
    for (let i = 0; i < k.length - TAG_MAX; i++) delete o[k[i]];
  }
  const f = TAG_FILE(acct), tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o));
  fs.renameSync(tmp, f);                     // erst schreiben, dann umbenennen: nie halb gelesen
}

const HIDDEN_FILE = () => path.join(DATA_DIR, 'hidden-accounts.json');
function readHidden() {
  try { const o = JSON.parse(fs.readFileSync(HIDDEN_FILE(), 'utf8')); return (o && typeof o === 'object') ? o : {}; }
  catch (e) { return {}; }
}
function writeHidden(o) {
  const tmp = HIDDEN_FILE() + '.neu.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2));
  fs.renameSync(tmp, HIDDEN_FILE());
}
// Ein ausgeblendetes Konto kommt von selbst zurueck, sobald es wieder liefert. "Vergessen"
// heisst also: weg mit dem, was da ist — kein Hausverbot. Sonst stuende man vor einem Konto,
// das laeuft und trotzdem nirgends auftaucht, und suchte den Fehler im EA.
const LIVE_MS = 10 * 60 * 1000;

const stateFile   = (acct) => { const d = dirForAccount(acct); return d ? path.join(d, 'mamal_cockpit.json') : ''; };
// v0.48-fix: an account's journal lies where its lines are — NOT necessarily where a
// matching cockpit.json lies. After a login change in the same terminal the JSON belongs to the new account,
// so the old account no longer found its own journal (history appeared empty).
const journalFile = (acct) => {
  const d = dirForAccount(acct);
  if (d) return path.join(d, 'MamalTrading_Journal.csv');
  if (!acct) return '';
  const needle = ';' + String(acct) + ';';
  for (const dir of allFilesDirs()) {
    const jf = path.join(dir, 'MamalTrading_Journal.csv');
    try { if (fs.readFileSync(jf, 'latin1').indexOf(needle) >= 0) return jf; } catch (e) { /* weiter */ }
  }
  return '';
};

// §07-fix: 'open' is macOS-only — on Windows/Linux the browser launch failed silently.
function openBrowser() {
  if (process.env.MAMAL_NOOPEN) return;
  const url = `http://localhost:${PORT}`;
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
            : process.platform === 'darwin' ? `open "${url}"`
            : `xdg-open "${url}"`;
  exec(cmd, { windowsHide: true }, err => {
    if (err) console.log(`Cockpit: Browser konnte nicht geoeffnet werden (${err.message}) — bitte ${url} manuell aufrufen.`);
  });
}
function readState(acct) {
  const f = stateFile(acct); if (!f) return null;
  try {
    const s = JSON.parse(fs.readFileSync(f, 'latin1'));
    // v0.38-fix (Verify): never deliver data of a FOREIGN account under the requested label.
    if (acct && String(s.account) !== String(acct)) return null;
    return s;
  }
  catch (e) { return null; }
}
function stateAgeMs(acct) {
  const f = stateFile(acct); if (!f) return null;
  try { return Date.now() - fs.statSync(f).mtimeMs; }
  catch (e) { return null; }
}

// Fallback: derive RuleId from the tag text when the column is empty.
function ruleFromTag(tag) {
  const t = (tag || '').trim();
  if (!t) return '';
  if (/^queue\s/i.test(t)) { const m = t.match(/\bR(\d{1,2})\b/i); return m ? 'R' + m[1] : ''; }
  if (/gesperrt/i.test(t)) return 'R4';
  if (/cooldown/i.test(t)) return 'R5';
  if (/wochensperre|wochen-verlustlimit/i.test(t)) return 'R18';
  if (/tagesziel/i.test(t)) return 'R13';
  if (/revenge/i.test(t)) return 'R25';
  if (/session|news/i.test(t)) return 'R16';
  return '';
}

// Parse the journal robustly (old 10-column and new 18-column lines mixed).
// v0.38: optionally filter by account — if another login was active earlier in a terminal,
// its lines stay out (column 3 = account number; old short lines without an account stay in).
// v0.45-fix (Verify): result cache. The dashboard polls /journal every 1.5s and /analytics every 15s —
// before, the (daily growing) CSV was completely re-read and re-parsed on EVERY request, noticeably
// expensive on a OneDrive-/AV-scanned path. Invalidation via mtime+size of the file.
const parseCache = new Map();
function parseAll(acct) {
  let raw;
  const jf = journalFile(acct); if (!jf) return [];
  let ck = '';
  try { const st = fs.statSync(jf); ck = st.mtimeMs + '|' + st.size; } catch (e) { return []; }
  const ckey = (acct || '') + '@' + jf;
  const hit = parseCache.get(ckey);
  if (hit && hit.ck === ck) return hit.rows;
  try { raw = fs.readFileSync(jf, 'latin1'); } catch (e) { return []; }
  const out = [];
  const want = acct ? String(acct) : '';
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.indexOf(';') < 0) continue;
    const c = line.split(';');
    if (c[0] === 'ServerTime') continue;
    let ev;
    if (c.length >= 17) {
      if (want && c[2] && c[2].trim() !== want) continue;   // foreign account in the same terminal journal
      // v0.38-fix (Verify): tag is free text and may contain ';' -> reassemble the rest,
      // otherwise the "net X" detection loses the amount and the close is missing from the calendar.
      ev = { time: c[0], event: c[6], symbol: c[7], dir: c[8],
             ticket: (c[14] || '').trim(),   // v0.52: carry the ticket along — basis of the trade file
             raw: c,                         // v0.62: raw columns (Balance, Lot, Entry, SL, TP, Risk%) for the trade file
             net: parseFloat(c[15]) || 0, ruleId: (c[16] || '').trim(), tag: c.slice(17).join(';') };
    } else {
      if (want) continue;   // v0.38-fix (Verify): do not attribute short lines without an account column to EVERY account
      ev = { time: c[0], event: c[1] || '', symbol: c[2] || '', dir: c[3] || '',
             net: 0, ruleId: '', tag: c[c.length - 1] || '' };
    }
    ev.date = (ev.time || '').slice(0, 10);
    ev.hour = parseInt((ev.time || '').slice(11, 13), 10); if (isNaN(ev.hour)) ev.hour = -1;
    const m = (ev.tag || '').match(/net\s+(-?\d+(?:\.\d+)?)/);   // the real realized net is (also) in the tag
    ev.tagNet = m ? parseFloat(m[1]) : null;
    if (!ev.ruleId) ev.ruleId = ruleFromTag(ev.tag);
    out.push(ev);
  }
  parseCache.set(ckey, { ck, rows: out });
  if (parseCache.size > 8) parseCache.delete(parseCache.keys().next().value);   // klein halten (wenige Konten)
  return out;
}

// Session bucket from the hour (roughly: night / morning / afternoon).
function sess(h) { return (h < 0 || h >= 22 || h < 7) ? 'Nacht' : (h < 14 ? 'Vormittag' : 'Nachmittag'); }

// Aggregation: calendar + rule weaknesses + discipline + edge (symbol×session) + blocked-hours heatmap.
function analytics(acct) {
  const all = parseAll(acct);
  const cal = {}, rules = {}, edge = {};
  const blockByHour = new Array(24).fill(0);
  const netByHour = new Array(24).fill(0);   // v0.39: when money is really earned/lost
  let netTotal = 0, tradesTotal = 0, blocksTotal = 0, fillsTotal = 0;
  let winSum = 0, winN = 0, lossSum = 0, lossN = 0;   // v0.39: Expectancy/Profit-Factor
  let manualN = 0, manualNet = 0;
  const thirds = [0,0,0];            // v0.52: entries per candle third (early/middle/late)
  const byTicketThird = {};          // ticket -> third, so that the CLOSE can attribute the result
  const thirdNet = [0,0,0];          // Net per third: does entering early pay off?                     // v0.44: report manual/foreign trades separately
  for (const e of all) {
    if (!e.date) continue;
    if (!cal[e.date]) cal[e.date] = { date: e.date, net: 0, closes: 0, wins: 0, losses: 0, blocks: 0, fills: 0, rules: 0, manual: 0, thirds: [0,0,0] };
    const d = cal[e.date];
    if (e.event === 'OPEN') {
      d.fills++; fillsTotal++;
      // v0.52: in which third of the running candle was the entry? The EA writes "K1/3".."K3/3"
      // into the tag. Entering late (K3/3) usually means: chasing the move.
      const km = (e.tag || '').match(/\bK([123])\/3\b/);
      if (km) { const i = +km[1] - 1; thirds[i]++; d.thirds[i]++; byTicketThird[e.ticket] = i; }
    }
    // Only REAL position results (tag "net X"), not mechanical queue/DELETE closes.
    // v0.44: CLOSE_MAN = manual/foreign trade (not from the panel) — counts toward the account truth
    //   (net/calendar/statistics) and is additionally reported separately as "manuell" (manual).
    const isMan = (e.event === 'CLOSE_MAN');
    if ((e.event === 'CLOSE' && e.tagNet !== null) || isMan) {
      const nt = isMan ? (e.net || 0) : e.tagNet;
      if (isMan) { d.manual++; manualN++; manualNet += nt; }
      d.net += nt; d.closes++; tradesTotal++; netTotal += nt;
      { const th = byTicketThird[e.ticket]; if (th !== undefined) thirdNet[th] += nt; }   // v0.52
      if (nt > 0) { d.wins++; winSum += nt; winN++; } else if (nt < 0) { d.losses++; lossSum += nt; lossN++; }
      if (e.hour >= 0) netByHour[e.hour] += nt;
      const sym = e.symbol || '?', s = sess(e.hour);
      if (!edge[sym]) edge[sym] = { symbol: sym, total: { net: 0, n: 0, w: 0, l: 0 }, sess: {} };
      if (!edge[sym].sess[s]) edge[sym].sess[s] = { net: 0, n: 0, w: 0, l: 0 };
      for (const b of [edge[sym].total, edge[sym].sess[s]]) { b.net += nt; b.n++; if (nt > 0) b.w++; else if (nt < 0) b.l++; }
    }
    if (e.event === 'BLOCKED') { d.blocks++; blocksTotal++; if (e.hour >= 0) blockByHour[e.hour]++; }
    if (e.ruleId && (e.event === 'BLOCKED' || e.event === 'CLOSE')) {
      d.rules++;
      if (!rules[e.ruleId]) rules[e.ruleId] = { id: e.ruleId, count: 0, blocked: 0, closed: 0, lastDate: e.date };
      const r = rules[e.ruleId];
      r.count++; r.lastDate = e.date;
      if (e.event === 'BLOCKED') r.blocked++; else r.closed++;
    }
  }
  const dates = Object.keys(cal).sort();
  const cells = [];
  for (const sym in edge) for (const s in edge[sym].sess) cells.push({ sym, s, ...edge[sym].sess[s] });
  cells.sort((a, b) => b.net - a.net);
  const best = cells[0] || null, worst = cells.length > 1 ? cells[cells.length - 1] : null;
  const attempts = fillsTotal + blocksTotal;
  return {
    calendar: cal,
    rules: Object.values(rules).sort((a, b) => b.count - a.count),
    edge: Object.values(edge).sort((a, b) => b.total.net - a.total.net),
    blockByHour,
    discipline: { fills: fillsTotal, blocks: blocksTotal, attempts, ratio: attempts ? fillsTotal / attempts : 0 },
    verdict: { best, worst },
    totals: { days: dates.length, netTotal, tradesTotal, blocksTotal, fillsTotal, manualN, manualNet },   // v0.44: manuelle Trades getrennt sichtbar
    // v0.39: metrics for the trade statistics card
    stats: {
      winN, lossN,
      winRate: (winN + lossN) ? winN / (winN + lossN) : 0,
      avgWin: winN ? winSum / winN : 0,
      avgLoss: lossN ? lossSum / lossN : 0,                       // negativ
      profitFactor: lossSum < 0 ? winSum / -lossSum : (winSum > 0 ? Infinity : 0),
      expectancy: (winN + lossN) ? netTotal / (winN + lossN) : 0,
      netByHour,
      thirds, thirdNet          // v0.52: entry timing within the candle
    },
    range: { first: dates[0] || null, last: dates[dates.length - 1] || null }
  };
}

// One day in detail (for the day page).
function dayDetail(d, acct) {
  const all = parseAll(acct).filter(e => e.date === d);
  let net = 0, closes = 0, wins = 0, losses = 0, blocks = 0, manual = 0;
  const rules = {};
  for (const e of all) {
    const man = (e.event === 'CLOSE_MAN');   // v0.44: manueller/fremder Trade
    if ((e.event === 'CLOSE' && e.tagNet !== null) || man) {
      const nt = man ? (e.net || 0) : e.tagNet;
      if (man) manual++;
      net += nt; closes++; if (nt > 0) wins++; else if (nt < 0) losses++;
    }
    if (e.event === 'BLOCKED') blocks++;
    if (e.ruleId && (e.event === 'BLOCKED' || e.event === 'CLOSE')) rules[e.ruleId] = (rules[e.ruleId] || 0) + 1;
  }
  return {
    date: d, net, closes, wins, losses, blocks, manual,
    rules: Object.entries(rules).map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count),
    events: all.reverse()
  };
}

// Trigger-Datei in ALLEN Terminal-Ordnern beobachten -> Browser oeffnen + Datei loeschen.
let lastOpen = 0;
setInterval(() => {
  for (const dir of allFilesDirs()) {
    const f = path.join(dir, 'mamal_cockpit_open.txt');
    fs.stat(f, (err, st) => {
      if (err) return;
      // v0.38-fix (Verify): only clean up ancient triggers (a click while the server was dead),
      // do NOT open — otherwise the browser pops up unexpectedly at the next Windows login.
      const stale = st && (Date.now() - st.mtimeMs > 120000);
      // Open ONLY if the file was actually removed (otherwise an endless loop on an unlink error).
      fs.unlink(f, (uerr) => {
        if (uerr || stale) return;
        const now = Date.now();
        if (now - lastOpen < 1500) return;    // Doppel-Events desselben Klicks entprellen
        lastOpen = now;
        openBrowser();
      });
    });
  }
}, 600);

// v0.39: equity time series — the server samples the equity of every LIVE writing account every 5s
// into cockpit/data/equity_<account>.csv (epochMs;equity;dayBase). The EA stays unchanged.
// v0.72: MAMAL_DATA_DIR, damit die Reihe auf einen Datentraeger zeigen kann. In einem
// Container liegt __dirname im Abbild — die Equity-Kurve waere nach jedem Deploy weg, und
// zwar endgueltig: sie wird hier aus den laufenden Konten abgetastet, nicht vom Agenten
// geschickt, also kann sie auch niemand nachliefern.
const DATA_DIR = process.env.MAMAL_DATA_DIR || path.join(__dirname, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); }
catch (e) { console.error('  WARNUNG: ' + DATA_DIR + ' ist nicht anlegbar (' + e.message + ') — keine Equity-Kurve.'); }
function equityFile(acct) { return path.join(DATA_DIR, 'equity_' + String(acct).replace(/\D/g, '') + '.csv'); }
// v0.73: Warteschlange sauber halten. Im selben Takt wie die Equity-Abtastung, weil beide
//   ohnehin die Kontoliste durchgehen.
setInterval(() => {
  if (RELAY_ROOT) return;                      // dort laeuft kein EA, der etwas quittieren koennte
  for (const a of accountsList()) {
    const d = dirForAccount(a.account);
    if (d) { try { sweepCmdQueue(d); } catch (e) { /* beim naechsten Mal */ } }
  }
}, 30000);

setInterval(() => {
  for (const a of accountsList()) {
    if (a.ageMs > 15000) continue;              // sample only accounts writing live
    if (typeof a.equity !== 'number') continue;
    if (!/^\d+$/.test(String(a.account))) continue;   // v0.39-fix (Verify): otherwise non-numeric IDs collide in equity_.csv (and the trim never kicks in)
    const line = Date.now() + ';' + a.equity + ';' + (a.dayBase != null ? a.dayBase : '') + '\n';
    fs.appendFile(equityFile(a.account), line, () => {});
  }
}, 5000);
// Cap the file: 1x per hour down to the last ~20k points (~1 day at 5s) + trim the rest of the week.
setInterval(() => {
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const p = path.join(DATA_DIR, f);
      if (!/^equity_\d+\.csv$/.test(f)) continue;
      if (fs.statSync(p).size < 2 * 1024 * 1024) continue;
      const lines = fs.readFileSync(p, 'latin1').split('\n');
      fs.writeFileSync(p, lines.slice(-20000).join('\n'), 'latin1');
    }
  } catch (e) { /* Trim ist Komfort, kein Muss */ }
}, 3600 * 1000);
function equitySeries(acct, n) {
  try {
    const raw = fs.readFileSync(equityFile(acct), 'latin1');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-(n || 2000)).map(l => {
      const c = l.split(';');
      return { t: Number(c[0]), eq: Number(c[1]), base: c[2] ? Number(c[2]) : null };
    }).filter(x => x.t > 0 && isFinite(x.eq));
  } catch (e) { return []; }
}

// ===== v0.76: Kursreihe je Symbol — die Grundlage fuer den Chart ==============
// WARUM DAS HIER ENTSTEHT UND NICHT IM EA: der EA schreibt ausschliesslich den
// MOMENTANKURS (quotes{bid,ask,dg,pt,stp}) — keinen einzigen Balken. Einen Chart
// "direkt vom Broker" gibt es also nicht abzuholen, und die Alternative waere, den
// EA zu aendern und in MetaEditor neu zu kompilieren. Das trifft ein laufendes
// Challenge-Konto mit einem EA, der nie live getestet wurde. Der Server dagegen
// bekommt denselben Kurs ohnehin alle zwei Sekunden frei Haus: er muss ihn nur
// behalten.
//
// GESPEICHERT WIRD NUR M1. Alles Groebere (M5, M15, M30, H1, H4) rechnet
// barsFor() daraus zusammen. Das ist der Unterschied zwischen einer Kursreihe und
// einem Chart mit umschaltbarer Zeiteinheit: eine rohe Punktfolge laesst sich
// nicht sinnvoll umschalten, Minutenkerzen schon. Eine Kerze je Minute und Symbol
// sind ~35 Byte; sieben Tage ergeben gut 10.000 Zeilen, also rund 350 kB je Symbol.
//
// GENOMMEN WIRD DER BID. MT4 zeichnet seine Charts aus dem Bid, und wer den Chart
// hier mit dem im Terminal vergleicht, soll dieselbe Linie sehen. Der Ask steckt
// weiter im Zustand und bleibt fuer Spread und Einstiegspreis zustaendig.
const BARS_DIR = path.join(DATA_DIR, 'bars');
try { fs.mkdirSync(BARS_DIR, { recursive: true }); }
catch (e) { console.error('  WARNUNG: ' + BARS_DIR + ' ist nicht anlegbar (' + e.message + ') — kein Chart.'); }

// Symbolnamen kommen vom Broker und koennen Punkte, Striche und Suffixe tragen
//   (XAUUSD.r, EURUSD-ECN). Alles andere faellt weg: der Name wird zum Dateinamen,
//   und ein Schraegstrich darin waere ein Pfad-Ausbruch.
function safeSym(x) { return String(x || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 24); }
function barFile(acct, sym) {
  return path.join(BARS_DIR, String(acct).replace(/\D/g, '') + '_' + safeSym(sym) + '.csv');
}

// Die offene Kerze lebt im Speicher und wird erst beim Minutenwechsel geschrieben.
//   Haette jede Abtastung eine Zeile angehaengt, waere die Datei zwoelfmal so gross
//   und muesste beim Lesen jedes Mal zusammengefasst werden.
const curBar = new Map();                      // "konto|symbol" -> {min,o,h,l,c}

setInterval(() => {
  for (const a of accountsList()) {
    if (a.ageMs > 15000) continue;             // nur Konten, die gerade liefern
    if (!/^\d+$/.test(String(a.account))) continue;
    const st = readState(a.account);
    if (!st || !st.quotes) continue;
    const minute = Math.floor(Date.now() / 60000) * 60000;
    for (const sym of Object.keys(st.quotes)) {
      const q = st.quotes[sym];
      const px = Number(q && q.bid);
      if (!isFinite(px) || px <= 0) continue;
      const key = a.account + '|' + sym;
      const b = curBar.get(key);
      if (!b || b.min !== minute) {
        if (b) fs.appendFile(barFile(a.account, sym),
                             b.min + ';' + b.o + ';' + b.h + ';' + b.l + ';' + b.c + '\n', () => {});
        curBar.set(key, { min: minute, o: px, h: px, l: px, c: px });
      } else {
        if (px > b.h) b.h = px;
        if (px < b.l) b.l = px;
        b.c = px;
      }
    }
  }
}, 5000);

// Deckel wie bei der Equity-Kurve: stuendlich auf die letzten sieben Tage kuerzen.
setInterval(() => {
  try {
    for (const f of fs.readdirSync(BARS_DIR)) {
      const fp = path.join(BARS_DIR, f);
      if (!/\.csv$/.test(f)) continue;
      if (fs.statSync(fp).size < 512 * 1024) continue;
      const lines = fs.readFileSync(fp, 'latin1').split('\n').filter(Boolean);
      fs.writeFileSync(fp, lines.slice(-10080).join('\n') + '\n', 'latin1');
    }
  } catch (e) { /* Kuerzen ist Komfort, kein Muss */ }
}, 3600 * 1000);

// Die Zeiteinheiten, die die Oberflaeche anbieten darf. Was hier nicht steht, gibt
//   es nicht — /series nimmt keinen frei gewaehlten Faktor entgegen.
const TF_MIN = { M1: 1, M5: 5, M15: 15, M30: 30, H1: 60, H4: 240 };

function barsFor(acct, sym, tf, n) {
  const step = TF_MIN[tf] || 5;
  const want = Math.min(600, Math.max(20, n || 180));
  let lines = [];
  try { lines = fs.readFileSync(barFile(acct, sym), 'latin1').split('\n').filter(Boolean); }
  catch (e) { lines = []; }
  // Die laufende Minute mit anhaengen, sonst haengt der Chart bis zu 60 s hinterher —
  //   und ausgerechnet die letzte Kerze ist die, auf die man beim Setzen des Stops schaut.
  const open = curBar.get(acct + '|' + sym);
  if (open) lines.push(open.min + ';' + open.o + ';' + open.h + ';' + open.l + ';' + open.c);
  const out = [];
  for (const l of lines.slice(-(want * step + step))) {
    const c = l.split(';');
    const t = Number(c[0]), o = Number(c[1]), h = Number(c[2]), lo = Number(c[3]), cl = Number(c[4]);
    if (!(t > 0) || !isFinite(o) || !isFinite(cl)) continue;
    const slot = Math.floor(t / (step * 60000)) * step * 60000;
    const last = out.length ? out[out.length - 1] : null;
    if (last && last[0] === slot) {
      if (h > last[2]) last[2] = h;
      if (lo < last[3]) last[3] = lo;
      last[4] = cl;
    } else out.push([slot, o, h, lo, cl]);
  }
  return out.slice(-want);
}

// ── v0.77: Kerzen vom EA, wenn es sie gibt ──────────────────────────────────
// Der Rekorder oben bleibt, er ist der Rueckfall: solange ein aelterer EA laeuft, und
// auf dem Relay, wo ueberhaupt kein MetaTrader steht. Liegen echte Balken vor, gewinnen
// sie — sie haben Historie ab Tag eins statt ab Einschaltzeitpunkt.
//
// EIN SCHREIBER JE DATEI, wie ueberall hier: das Cockpit schreibt nur den Wunsch, der EA
// nur die Kerzen. Der Stempel darin ist kein Schmuck — ohne ihn schriebe der EA die Datei
// bis in alle Ewigkeit alle zwei Sekunden neu, auch wenn niemand mehr hinsieht.
function askChart(acct, sym, tf, n) {
  if (RELAY_ROOT) return false;                  // dort liest kein MetaTrader mit
  const dir = dirForAccount(acct);
  if (!dir) return false;
  try {
    fs.writeFileSync(path.join(dir, 'mamal_chartreq.txt'),
                     sym + '|' + tf + '|' + n + '|' + Math.floor(Date.now() / 1000) + '\n', 'latin1');
    return true;
  } catch (e) { return false; }
}

// ── v0.89: Der Scanner ──────────────────────────────────────────────────────
// Gerechnet wird im EA, nicht hier. Das Cockpit schreibt nur, WELCHE Symbole es sehen
// will, und liest, was zurueckkommt. Derselbe Grundsatz wie beim Chart: ein Schreiber
// je Datei. Der Stempel sagt dem EA, dass jemand hinsieht -- sonst rechnet er nicht.
function scanAsk(acct, syms) {
  const dir = dirForAccount(acct);
  if (!dir) return false;
  const list = (syms || []).map(safeSym).filter(Boolean).slice(0, 12);
  if (!list.length) return false;
  try {
    fs.writeFileSync(path.join(dir, 'mamal_scanreq.txt'),
                     list.join('|') + '|' + Math.floor(Date.now() / 1000) + '\n', 'latin1');
    return true;
  } catch (e) { return false; }
}
// Eine Zeile je Symbol und Zeiteinheit: SYM;TF;Einstufung;Ruecklauf;Tief;Hoch;Richtung;
//   Stellen;Zeit Hoch;Zeit Tief. Was der EA nicht messen konnte, kommt als 9 (laedt) oder
//   -1 (unbekannt) herein und wird hier NICHT zu einer Zahl geschoent.
function readScan(acct) {
  const dir = dirForAccount(acct);
  if (!dir) return { ok: false, error: 'kein Ordner' };
  let lines;
  try { lines = fs.readFileSync(path.join(dir, 'mamal_scan.csv'), 'latin1').split(/\r?\n/).filter(Boolean); }
  catch (e) { return { ok: true, wait: true, rows: [] }; }   // noch nichts da ist kein Fehler
  if (!lines.length || lines[0].charAt(0) !== '#') return { ok: true, wait: true, rows: [] };
  const hd = lines[0].slice(1).split(';');
  const tzoff = Number(hd[3]) || 0;
  const rows = [];
  for (const l of lines.slice(1)) {
    const c = l.split(';');
    if (c.length < 10) continue;
    rows.push({ sym: c[0], tf: String(c[1] || '').toUpperCase(), bias: Number(c[2]),
                r: Number(c[3]), lo: Number(c[4]), hi: Number(c[5]), dir: Number(c[6]),
                dg: Number(c[7]) || 2,
                tHi: (Number(c[8]) || 0) * 1000, tLo: (Number(c[9]) || 0) * 1000 });
  }
  return { ok: true, at: (Number(hd[1]) || 0) * 1000, n: Number(hd[2]) || 0,
           tzoff: tzoff, k: Number(hd[4]) || 0, look: Number(hd[5]) || 0, rows: rows };
}

// iTime() liefert BROKERZEIT, der Rekorder oben UTC. Zwei Quellen auf zwei Zeitachsen
//   waeren ein Chart, der beim Quellenwechsel springt — deshalb wird hier alles auf
//   UTC-Millisekunden gebracht. Der Versatz steht in der Kopfzeile und geht mit hinaus,
//   damit die Oberflaeche die Brokerzeit anzeigen kann, ohne sie zu erraten.
function eaBars(acct, sym, tf, want) {
  const dir = dirForAccount(acct);
  if (!dir) return null;
  let lines;
  try { lines = fs.readFileSync(path.join(dir, 'mamal_bars.csv'), 'latin1').split(/\r?\n/).filter(Boolean); }
  catch (e) { return null; }
  if (!lines.length || lines[0].charAt(0) !== '#') return null;
  const hd = lines[0].slice(1).split(';');
  // Die Datei beantwortet IMMER nur den letzten Wunsch. Passt sie nicht zur Frage, ist
  //   der EA noch nicht umgeschwenkt — dann lieber den Rekorder zeigen als fremde Kerzen.
  if (hd[0] !== sym || String(hd[1] || '').toUpperCase() !== tf) return null;
  const tzoff = Number(hd[4]) || 0;
  const bars = [];
  for (const l of lines.slice(1)) {
    const c = l.split(';');
    const t = Number(c[0]), o = Number(c[1]), h = Number(c[2]), lo = Number(c[3]), cl = Number(c[4]);
    if (!(t > 0) || !isFinite(o) || !isFinite(cl)) continue;
    bars.push([(t - tzoff) * 1000, o, h, lo, cl]);
  }
  return { bars: bars.slice(-want), loading: hd[3] === '1', tzoff, digits: Number(hd[5]) || null };
}

// ===== v0.62: Trade-Akte =====================================================
// Builds a complete file out of the journal lines of ONE ticket and formulates
// a plain-text summary from it — including the question whether moving
// SL/TP helped or hurt the trade.
function shotsFor(ticket, acct) {
  const dir = dirForAccount(acct) || currentFiles();
  if (!dir) return [];
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return []; }
  const re = new RegExp('^Mamal_' + ticket + '_([a-z0-9]+)_(\\d+)\\.png$', 'i');
  return files.map(f => { const m = f.match(re); return m ? { file: f, kind: m[1], ts: +m[2] } : null; })
              .filter(Boolean).sort((a, b) => a.ts - b.ts);
}
function num(x) { const v = parseFloat(String(x).replace(',', '.')); return isFinite(v) ? v : 0; }

// v0.65: rescue legacy data. Up to EA v0.64 the group path of the close resolution wrote the CLOSE line with
//   ticket 0 — the result could not be attributed to its entry, the file showed EVERY trade as "offen" (open).
//   After the fact only CLOSING is still possible: same symbol, same direction, oldest still open position
//   first (FIFO). That is a reasoned guess, not a fact — every number obtained that way is marked
//   as "zugeordnet" (attributed), so that nobody takes it for ticket-accurate. New closes no longer need this.
function orphanCloseMap(rows) {
  const opens = [], map = new Map();
  for (const e of rows) {
    if (e.event === 'OPEN' && e.ticket && String(e.ticket) !== '0') {
      opens.push({ ticket: String(e.ticket), symbol: e.symbol, dir: e.dir, used: false });
      continue;
    }
    if (e.event !== 'CLOSE' || e.tagNet === null) continue;
    const tk = String(e.ticket || '');
    if (tk && tk !== '0') {                       // ab v0.65: Ticket steht dran, nichts zu raten
      const o = opens.find(x => !x.used && x.ticket === tk); if (o) o.used = true;
      continue;
    }
    const dir  = (e.dir && e.dir !== '-') ? e.dir : null;   // Schutz-Closes tragen "-"
    const cand = opens.filter(x => !x.used && x.symbol === e.symbol && (!dir || x.dir === dir));
    // Attribute ONLY when unambiguous. The obvious FIFO approach (oldest entry first) is
    // demonstrably wrong: a position opened later can close earlier. Checked against the user's
    // account statement — of nine lines, two were swapped. A wrong number with "circa"
    // in front of it is worse than an honest "unknown", because it looks like a measured value.
    if (cand.length !== 1) { for (const c of cand) c.ambiguous = true; continue; }
    cand[0].used = true;
    map.set(cand[0].ticket, e);
  }
  return map;
}

function tradeDossier(ticket, acct) {
  if (!ticket) return { ok: false, error: 'kein Ticket' };
  const rows = parseAll(acct).filter(e => String(e.ticket || '') === String(ticket));
  if (!rows.length) return { ok: false, error: 'kein Eintrag zu Ticket ' + ticket };
  const open  = rows.find(e => e.event === 'OPEN') || null;
  let   close = rows.find(e => e.event === 'CLOSE' && e.tagNet !== null) || null;
  let   inferred = false, backfilled = false;
  // v0.65: order of truth: (1) CLOSE with ticket, (2) CLOSE_HIST from the MT4 account history
  //   (exact, from the broker), (3) only when unambiguous: attribution via symbol+order (a guess).
  if (!close) {
    const hist = rows.find(e => e.event === 'CLOSE_HIST' && e.tagNet !== null);
    if (hist) { close = hist; backfilled = true; }
  }
  if (!close) {
    const m = orphanCloseMap(parseAll(acct));
    if (m.has(String(ticket))) { close = m.get(String(ticket)); inferred = true; }
  }
  const moves = rows.filter(e => e.event === 'SLTP_MOVE');
  const panel = rows.filter(e => e.event === 'PANEL_CLOSE');
  const be    = rows.filter(e => e.event === 'BREAKEVEN');

  // Assessment of the moves: the EA already writes its verdict into the tag.
  let slWorse = 0, slBetter = 0, tpShorter = 0, tpLonger = 0;
  for (const m of moves) {
    const t = m.tag || '';
    // v0.67: read the MACHINE CODE, not the prose. The EA prefixes every verdict with a stable
    //   token ([SL_WORSE], [TP_LONGER], ...). Before that, this classification matched German wording,
    //   which meant translating the journal would silently zero these counters with no error at all.
    //   The German patterns stay as a fallback so journals written before v0.67 still evaluate.
    const code = (t.match(/^\[([A-Z_]+)\]/) || [])[1] || '';
    if (code) {
      if (code === 'SL_WORSE'   || code === 'SL_GONE')   slWorse++;
      else if (code === 'SL_BETTER')                     slBetter++;
      else if (code === 'TP_SHORTER')                    tpShorter++;
      else if (code === 'TP_LONGER')                     tpLonger++;
    }
    else if (/Risiko ERHOEHT|Risiko unbegrenzt/i.test(t)) slWorse++;
    else if (/Risiko gesenkt/i.test(t))              slBetter++;
    else if (/Gewinn abgekuerzt|Gewinn abgekürzt/i.test(t)) tpShorter++;
    else if (/Ziel vergroessert|Ziel vergrößert/i.test(t))  tpLonger++;
  }
  // Original risk in account currency: Risk% of the OPEN line applied to the balance of that same line.
  const plannedRisk = open ? num(open.raw && open.raw[3]) * num(open.raw && open.raw[13]) / 100 : 0;
  const net = close ? close.tagNet : null;
  const third = open ? ((open.tag || '').match(/\bK([123])\/3\b/) || [])[1] : null;

  // ---- Zusammenfassung formulieren -----------------------------------------
  const S = [];
  if (open) {
    S.push(`${open.dir} ${open.symbol} opened with ${num(open.raw[9]).toFixed(2)} lots at ${(open.time||'').slice(11)}` +
           (plannedRisk ? ` — planned risk ${plannedRisk.toFixed(2)}.` : '.'));
    if (third) S.push(third === '1' ? 'Entry in the first third of the candle — early, not chasing.'
                    : third === '2' ? 'Einstieg im mittleren Kerzendrittel.'
                    : 'Entry in the last third of the candle — late; often a reaction to a move that already happened.');
  }
  if (!moves.length) S.push('SL and TP stayed unchanged — the plan was followed.');
  else {
    S.push(`SL/TP was moved ${moves.length}× (${slBetter}× lowering risk, ${slWorse}× raising risk` +
           `${tpShorter ? `, ${tpShorter}× target shortened` : ''}${tpLonger ? `, ${tpLonger}× target extended` : ''}).`);
    if (slWorse) S.push('Warning: the stop was moved away from the entry — that pushes the loss beyond the plan. It is the most expensive recurring pattern in trading.');
    if (slBetter && !slWorse) S.push('The stop was only tightened — clean risk management.');
    if (tpShorter) S.push('The target was pulled closer: this makes your wins systematically smaller than your losses.');
  }
  if (be.length) S.push('Position was secured at break-even via RISK FREE.');
  if (panel.length) S.push(`${panel.length}× closed via a panel button (${panel.map(x => (x.tag||'').split(' ')[0]).join(', ')}).`);
  if (net !== null) {
    S.push(net >= 0 ? `Result: +${net.toFixed(2)} — in profit.` : `Result: ${net.toFixed(2)}.`);
    if (backfilled) S.push('This result comes from the MT4 account history (backfill) — ticket and amount exactly as at the broker.');
    if (inferred) S.push('Note: this result was matched by symbol and order, not by ticket number — up to EA v0.64 it was missing from the close line. With several open positions in the same symbol the match can be wrong; the broker statement is authoritative.');
    if (net < 0 && plannedRisk > 0 && Math.abs(net) > plannedRisk * 1.15)
      S.push(`The loss is ${(Math.abs(net) / plannedRisk).toFixed(1)}× above the planned risk — check the cause (moved stop, slippage or gap).`);
    if (net < 0 && plannedRisk > 0 && Math.abs(net) <= plannedRisk * 1.15)
      S.push('The loss stayed within the planned range — that is exactly how a stop should work.');
  } else {
    // v0.65: up to EA v0.64 the group path of the close resolution wrote the CLOSE line with ticket 0. A
    //   result could therefore never be attributed to its entry — the file claimed for EVERY trade
    //   "noch offen" (still open). For entries from that period this can no longer be repaired from the journal; better
    //   journal; naming that honestly beats going on claiming "open".
    // v0.74: Diese Schwelle ist UNGEFAEHR, und das ist Absicht. open.time ist die
    //   Zeit des BROKER-Servers; ohne Zeitzonen-Angabe liest Date.parse sie als
    //   LOKALE Zeit und vergleicht sie dann mit Date.now(). Die sechs Stunden sind
    //   damit um den Versatz zwischen Rechner und Broker verschoben - bei FTMO
    //   typisch ein bis zwei Stunden. Nicht repariert, weil die Schwelle nur
    //   zwischen zwei ERKLAERSAETZEN entscheidet, nicht ueber eine Regel; ein
    //   Fehler von zwei Stunden bei sechs aendert fuer den Leser nichts.
    //   Beim Umzug auf einen Server aber zu beachten: laeuft der auf einer anderen
    //   Zeitzone als der PC, liest dieselbe Trade-Akte dort anders. Darum beide
    //   Maschinen auf dieselbe Zeitzone stellen.
    const openTs = open && open.time ? Date.parse(open.time.replace(/\./g, '-').replace(' ', 'T')) : NaN;
    const stale  = Number.isFinite(openTs) && (Date.now() - openTs > 6 * 3600 * 1000);
    S.push(stale
      ? 'Result cannot be matched: the entry is further back, and up to EA v0.64 no ticket was written to the close line. The real outcome is in your broker statement. From v0.65 on, the result is booked again.'
      : 'Position is still open — the result is recorded once it closes.');
  }

  return { ok: true, ticket, open, close, moves, panel, be,
           stats: { moves: moves.length, slWorse, slBetter, tpShorter, tpLonger, plannedRisk, net, third, inferred, backfilled },
           shots: shotsFor(ticket, acct), summary: S };
}
// List of all tickets with short info (for the overview)
function tradeList(acct) {
  const rows = parseAll(acct);
  const map = new Map();
  for (const e of rows) {
    const tk = String(e.ticket || '');
    if (!tk || tk === '0') continue;
    // v0.65: an addendum alone does not yet make a list entry — otherwise trades from BEFORE the
    //   EA showed up right at the top with the addendum's time. Only tickets that have an entry.
    if (!map.has(tk) && e.event === 'CLOSE_HIST') continue;
    if (!map.has(tk)) map.set(tk, { ticket: tk, symbol: e.symbol, dir: e.dir, time: e.time, net: null, moves: 0, shots: 0, third: null });
    const t = map.get(tk);
    if (e.event === 'OPEN') { t.time = e.time; t.symbol = e.symbol; t.dir = e.dir;
                              const m = (e.tag||'').match(/\bK([123])\/3\b/); if (m) t.third = +m[1]; }
    if (e.event === 'SLTP_MOVE') t.moves++;
    if (e.event === 'CLOSE' && e.tagNet !== null) { t.net = e.tagNet; t.inferred = false; t.backfilled = false; }
    else if (e.event === 'CLOSE_HIST' && e.tagNet !== null && t.net === null) { t.net = e.tagNet; t.backfilled = true; }
  }
  const out = [...map.values()];
  const orphan = orphanCloseMap(rows);          // v0.65: legacy data without a ticket in the close line
  for (const t of out) {
    if (t.net === null && orphan.has(t.ticket)) { t.net = orphan.get(t.ticket).tagNet; t.inferred = true; }
    if (t.backfilled) t.inferred = false;   // exakt schlaegt Vermutung
    t.shots = shotsFor(t.ticket, acct).length;
  }
  return out.sort((a, b) => String(b.time).localeCompare(String(a.time))).slice(0, 200);
}

function sendJson(res, obj) {
  // v0.67: charset explicitly. Without it an HTTP client is entitled to fall back to ISO-8859-1,
  //   which turns every em dash and umlaut in the dossier into mojibake. Browsers guess UTF-8 for
  //   JSON and got away with it; anything else reading this API did not.
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
// Host-Header pruefen (DNS-Rebinding-Schutz).
const HOST_OK = new RegExp('^(localhost|127\\.0\\.0\\.1)(:' + PORT + ')?$', 'i');
function hostAllowed(req) {
  const h = req.headers.host;
  if (!h) return false;
  const host = h.trim().toLowerCase();
  if (HOST_OK.test(host)) return true;
  // v0.70: ohne Port vergleichen, damit MAMAL_HOSTS keinen Port enthalten muss.
  return EXTRA_HOSTS.includes(host) || EXTRA_HOSTS.includes(host.replace(/:\d+$/, ''));
}
// v0.70: CSRF. Fehlt der Origin-Header (curl, CLI), ist es kein Browser-Formular und der
// Angriffsweg existiert nicht. Ist er gesetzt, muss er auf denselben Host zeigen.
function originOk(req) {
  const orig = req.headers.origin;
  if (!orig) return true;
  try { return hostAllowed({ headers: { host: new URL(orig).host } }); }
  catch (e) { return false; }
}
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function loginPage(res, errorMsg, status) {
  fs.readFile(path.join(__dirname, 'login.html'), 'utf8', (err, html) => {
    if (err) { res.writeHead(500); return res.end('login.html fehlt'); }
    if (errorMsg) html = html.replace('<!--ERRORBOX-->', '<div class="err">' + escHtml(errorMsg) + '</div>');
    // Der Hinweis muss zu DIESER Instanz passen. Auf dem Hoster laeuft kein `node server.js`
    //   zum Anfassen, und sein Dateisystem ist fluechtig — dort fuehrt der Weg ueber die
    //   Umgebungsvariablen. Stand vorher pauschal der lokale Befehl da: eine Sackgasse.
    const k = auth.configSource().kind;
    html = html.replace('<!--HINT-->', (k === 'env' || k === 'plain')
      ? 'Ausgesperrt? Beim Hoster <code>MAMAL_PASS_PLAIN</code> auf ein Passwort setzen' +
        ' (min. 10 Zeichen). Der Dienst startet neu, damit kommt man herein — danach unter' +
        ' <b>Passwort</b> ein richtiges setzen und die Variable wieder loeschen.'
      : 'Passwort setzen oder aendern:<br><code>node server.js --set-password</code>');
    res.writeHead(status || 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
}
function handleLogin(req, res) {
  if (req.method === 'GET') {
    if (auth.validSession(auth.parseCookies(req)['mamal_sess'])) {
      res.writeHead(302, { Location: '/' }); return res.end();
    }
    return loginPage(res, '', 200);
  }
  if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
  if (!originOk(req)) { res.writeHead(403); return res.end('Origin'); }
  let body = '', tooBig = false;
  // setEncoding, nicht Buffer-zu-String je Haeppchen: ein Umlaut, dessen zwei Bytes auf zwei
  //   Haeppchen fallen, wuerde sonst zu einem Ersatzzeichen — und ein Passwort mit ae, oe, ue
  //   oder ss liesse sich dauerhaft nicht eingeben, ohne dass irgendwo ein Fehler stuende.
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; if (body.length > 4096) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) return;
    // v0.72: Die Sperre weist nicht mehr ab, sie drosselt. Ein richtiges Passwort kommt immer
    //   durch, spaetestens nach zehn Sekunden — sonst waere die Sperre eine Waffe gegen den
    //   Eigentuemer, und genau das ist hinter einem Proxy der wahrscheinlichere Angriff.
    const wait = auth.lockedFor(req);
    if (wait > 0 && !auth.allowTryWhileLocked(req))
      return loginPage(res, 'Zu viele Fehlversuche. Es wird weiter geprueft, aber nur alle'
                          + ' 10 Sekunden — gleich noch einmal.', 429);
    // Und ein Riegel ueber alle Adressen hinweg: jede Pruefung kostet 60-100 ms Rechenzeit,
    //   in denen der Server nichts anderes tut.
    if (!auth.hashBudgetOk())
      return loginPage(res, 'Gerade zu viele Anmeldeversuche. In ein paar Sekunden noch einmal.', 429);
    if (!auth.verifyPassword(new URLSearchParams(body).get('password') || '')) {
      auth.noteFailure(req);
      return loginPage(res, wait > 0 ? 'Falsches Passwort. Die Sperre laeuft weiter.' : 'Falsches Passwort.', 401);
    }
    auth.noteSuccess(req);
    const flags = ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=' + (auth.SESSION_HOURS * 3600)];
    if (SECURE_COOKIE) flags.push('Secure');   // ohne TLS wuerde Secure das Cookie unbrauchbar machen
    res.writeHead(302, {
      Location: '/', 'Cache-Control': 'no-store',
      'Set-Cookie': 'mamal_sess=' + auth.makeSession() + '; ' + flags.join('; '),
    });
    res.end();
  });
}
// ── v0.71 Relay-Aufnahme ────────────────────────────────────────────────────────────────
// Maschine zu Maschine, deshalb Token statt Sitzung: der Push-Agent hat keinen Browser und
// kein Cookie. Der Vergleich laeuft zeitkonstant, sonst verraet die Antwortzeit das Token
// Zeichen fuer Zeichen.
const RELAY_ROOT   = process.env.MAMAL_FILES_ROOT || '';
const INGEST_TOKEN = process.env.MAMAL_INGEST_TOKEN || '';
function tokenOk(got) {
  if (!INGEST_TOKEN || !got) return false;
  const a = Buffer.from(String(got)), b = Buffer.from(INGEST_TOKEN);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}
function handleIngest(req, res) {
  if (!RELAY_ROOT)  { res.writeHead(404); return res.end('kein Relay-Modus (MAMAL_FILES_ROOT fehlt)'); }
  if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
  if (!tokenOk(req.headers['x-mamal-token'])) { res.writeHead(401); return res.end('Token'); }
  let body = '', tooBig = false;
  req.on('data', (c) => { body += c; if (body.length > 12 * 1024 * 1024) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) return;
    let d; try { d = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('JSON kaputt'); }
    const acct = String((d && d.account) || '').replace(/\D/g, '');   // nur Ziffern -> kein Pfad-Ausbruch
    if (!acct) { res.writeHead(400); return res.end('account fehlt'); }
    const dir = path.join(RELAY_ROOT, acct);
    try {
      fs.mkdirSync(dir, { recursive: true });
      // latin1 wie der Rest: readState() liest die Datei genauso, und der EA schreibt ANSI.
      const sf = path.join(dir, 'mamal_cockpit.json');
      if (d.state) {
        fs.writeFileSync(sf, JSON.stringify(d.state), 'latin1');
        // Die Quell-Aenderungszeit uebernehmen. Ohne das traegt JEDE eingehende Datei den
        //   Zeitpunkt der Aufnahme, alle Konten sind gleich "frisch", und currentFiles()
        //   waehlt zufaellig — im Test gewann ein zwei Tage altes Konto gegen das aktive.
        //   In die Zukunft darf es dabei nicht gehen: die Uhr des Agenten kann vorgehen,
        //   und ein negatives Alter wuerde als "gerade eben" durchgehen.
        const src = Number(d.mtimeMs);
        if (isFinite(src) && src > 0) {
          const t = Math.min(src, Date.now()) / 1000;
          try { fs.utimesSync(sf, t, t); } catch (e) { /* nicht kritisch */ }
        }
      }
      if (typeof d.journal === 'string') fs.writeFileSync(path.join(dir, 'MamalTrading_Journal.csv'), d.journal, 'latin1');
    } catch (e) { res.writeHead(500); return res.end('Schreibfehler'); }
    // hasJournal zurueckmelden. Der Container startet mit leerem Verzeichnis neu, und das
    //   Journal wird nur bei Aenderung gesendet — ohne dieses Signal bliebe es nach einem
    //   Neustart fehlen, bis der naechste Trade schliesst. Das kann Stunden dauern.
    let hasJournal = false;
    try { hasJournal = fs.statSync(path.join(dir, 'MamalTrading_Journal.csv')).size > 0; } catch (e) {}
    sendJson(res, { ok: true, account: acct, hasJournal });
  });
}
function handleLogout(req, res) {
  res.writeHead(302, {
    Location: '/login', 'Cache-Control': 'no-store',
    'Set-Cookie': 'mamal_sess=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
  });
  res.end();
}
// ── v0.72: /passwort — den Zugang verwalten, ohne node auf einem eigenen Rechner ────────
//
// WARUM DAS EXISTIERT: --set-password und --check-password brauchen eine Kommandozeile auf
// GENAU DIESER Maschine. Bei einem Hoster gibt es die nicht. Bisher musste das Passwort
// deshalb auf dem eigenen Rechner erzeugt und als Variablen hinuebergetragen werden — ein
// Umweg, der genau dann im Weg steht, wenn man unterwegs ist und nur ein Telefon hat.
// Hier macht es der Server selbst.
function passwortBox(kind, html) { return '<div class="res ' + kind + '">' + html + '</div>'; }

function passwortStatus(src) {
  const where = {
    plain: 'aus <code>MAMAL_PASS_PLAIN</code> — dem Klartext-Notzugang in der Variablenliste des Hosters.',
    file:  'aus der Datei <code>' + escHtml(src.path) + '</code>.',
    env:   'aus <code>MAMAL_PASS_HASH</code> und <code>MAMAL_PASS_SALT</code> in der Variablenliste des Hosters.',
    none:  'nirgendwo — es ist kein Passwort gesetzt. Dann ist das Cockpit nur auf localhost erreichbar.',
  }[src.kind] || '—';
  let out = '<p class="src">Es gilt ' + where + '</p>';
  if (src.kind === 'plain')
    out += '<p class="src"><b>Diese Variable gehoert geloescht</b>, sobald hier ein Passwort steht.'
         + ' Ein Klartext-Passwort in einer Variablenliste wird mitkopiert, mitfotografiert und'
         + ' mitgeschickt. Und solange sie da ist, gewinnt sie gegen jedes hier gesetzte Passwort.</p>';
  out += src.canWrite
    ? '<p class="src">Ein hier gesetztes Passwort landet in <code>' + escHtml(src.path)
      + '</code> und ueberlebt Neustart und Deploy.</p>'
    : (src.missingDir
      ? '<p class="src"><b>Achtung:</b> <code>MAMAL_CONFIG</code> zeigt nach <code>'
        + escHtml(src.path) + '</code>, aber das Verzeichnis <code>' + escHtml(src.missingDir)
        + '</code> gibt es dort gar nicht. Fast immer heisst das: der Datentraeger ist nicht'
        + ' (oder woanders) eingehaengt. Solange das so ist, wird hier nichts gespeichert —'
        + ' die Seite gibt stattdessen die vier Variablen aus.</p>'
      : '<p class="src">Dieser Dienst hat keinen haltbaren Platz fuer die Datei —'
      + ' <code>MAMAL_CONFIG</code> ist nicht gesetzt, und das Dateisystem eines Containers ist'
      + ' beim naechsten Deploy wieder leer. Ein hier gesetztes Passwort wird deshalb bewusst'
      + ' <b>nicht gespeichert</b>; die Seite gibt stattdessen die vier Variablen aus. Dauerhaft'
      + ' loest das ein Datentraeger plus <code>MAMAL_CONFIG=/data/cockpit-config.json</code>.</p>');
  return out;
}

function passwortPage(res, result, status) {
  fs.readFile(path.join(__dirname, 'passwort.html'), 'utf8', (err, html) => {
    if (err) { res.writeHead(500); return res.end('passwort.html fehlt'); }
    html = html.replace('<!--RESULT-->', result || '')
               .replace('<!--STATUS-->', passwortStatus(auth.configSource()));
    res.writeHead(status || 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  });
}

function handlePasswort(req, res) {
  if (req.method === 'GET')   return passwortPage(res, '', 200);
  if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
  let body = '', tooBig = false;
  // setEncoding, nicht Buffer-zu-String je Haeppchen: ein Umlaut, dessen zwei Bytes auf zwei
  //   Haeppchen fallen, wuerde sonst zu einem Ersatzzeichen — und ein Passwort mit ae, oe, ue
  //   oder ss liesse sich dauerhaft nicht eingeben, ohne dass irgendwo ein Fehler stuende.
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; if (body.length > 4096) { tooBig = true; req.destroy(); } });
  req.on('end', () => {
    if (tooBig) return;
    const f = new URLSearchParams(body);
    const action = f.get('action') || '';

    // Pruefen: aendert nichts, antwortet nur ja oder nein. Ersetzt --check-password.
    if (action === 'check') {
      const c = auth.readConfig();
      if (!c) return passwortPage(res, passwortBox('info', 'Es ist kein Passwort gesetzt — nichts zu pruefen.'), 200);
      // Dieselbe Bremse wie bei der Anmeldung. Ohne sie waere diese Seite ein stilles
      //   Passwort-Orakel fuer jeden, der an ein Sitzungs-Cookie gekommen ist: beliebig oft
      //   raten, ohne Fehlversuch irgendwo, und jede Antwort kostet 60-100 ms Rechenzeit.
      const wait = auth.lockedFor(req);
      if (wait > 0 && !auth.allowTryWhileLocked(req))
        return passwortPage(res, passwortBox('bad', 'Zu viele Versuche. Nur alle 10 Sekunden einer.'), 429);
      if (!auth.hashBudgetOk())
        return passwortPage(res, passwortBox('bad', 'Gerade zu viele Pruefungen. In ein paar Sekunden noch einmal.'), 429);
      const ok = auth.matchesHash(f.get('pc') || '', c.passHash, c.passSalt);
      if (ok) auth.noteSuccess(req); else auth.noteFailure(req);
      return passwortPage(res, ok
        ? passwortBox('ok',  '<b>Passt.</b> Dieses Passwort gehoert zu dem Hash, der hier gerade gilt.')
        : passwortBox('bad', '<b>Passt nicht.</b> Der hier geltende Hash gehoert zu einem anderen Passwort.'), 200);
    }
    if (action !== 'set') return passwortPage(res, passwortBox('bad', 'Unbekannte Aktion.'), 400);

    const p1 = f.get('p1') || '', p2 = f.get('p2') || '';
    if (p1 !== p2)        return passwortPage(res, passwortBox('bad', 'Die beiden Eingaben stimmen nicht ueberein.'), 400);
    if (p1.length < 10)   return passwortPage(res, passwortBox('bad', 'Mindestens 10 Zeichen.'), 400);
    // Das bisherige Passwort gehoert dazu. Ein Sitzungs-Cookie allein darf nicht reichen:
    //   sonst macht ein abhanden gekommenes Cookie aus einem Mitleser jemanden, der den
    //   Eigentuemer dauerhaft aussperrt — ein Cookie ist zurueckziehbar, ein geaendertes
    //   Passwort nicht. Nur wenn es ueberhaupt keines gibt, ist nichts zu bestaetigen.
    if (auth.isConfigured()) {
      if (!auth.hashBudgetOk())
        return passwortPage(res, passwortBox('bad', 'Gerade zu viele Pruefungen. In ein paar Sekunden noch einmal.'), 429);
      if (!auth.verifyPassword(f.get('cur') || ''))
        return passwortPage(res, passwortBox('bad', 'Das bisherige Passwort stimmt nicht. Es bleibt alles, wie es war.'), 401);
    }

    const src = auth.configSource();
    if (src.canWrite) {
      try { auth.setPassword(p1); }
      catch (e) { return passwortPage(res, passwortBox('bad', 'Konnte nicht gespeichert werden: ' + escHtml(e.message)), 500); }
      let msg = '<b>Passwort gesetzt.</b> Gespeichert in <code>' + escHtml(src.path) + '</code>.';
      // Stimmt nur, wenn die Datei auch gilt. Unter MAMAL_PASS_PLAIN haengen Schluessel und
      //   Epoche weiter an der Variablen — die Sitzung laeuft also einfach weiter, und zu
      //   behaupten sie sei beendet waere genau die Art kleiner Unwahrheit, nach der man
      //   spaeter dem Rest der Seite nicht mehr glaubt.
      if (src.kind === 'plain')
        msg += ' <b>Es gilt aber weiter <code>MAMAL_PASS_PLAIN</code></b> — loesche die Variable'
             + ' beim Hoster. Erst dann greift das neue Passwort, und erst dann sind die offenen'
             + ' Sitzungen beendet; diese hier bleibt bis dahin bestehen.';
      else
        msg += ' Alle offenen Sitzungen sind damit abgemeldet, diese hier beim naechsten Aufruf.';
      return passwortPage(res, passwortBox('ok', msg), 200);
    }

    // Kein haltbarer Platz: lieber die Variablen ausgeben als eine Datei schreiben, die der
    //   naechste Deploy wegwirft. Sonst waere es ein Passwort, das stumm wieder verschwindet.
    let msg = '<b>Diese vier Variablen beim Hoster hinterlegen</b> und die alten damit ersetzen.'
            + ' Der Dienst startet daraufhin neu, dann gilt das neue Passwort:'
            + '<pre>' + escHtml(auth.envForPassword(p1).join('\n')) + '</pre>'
            + 'Sie enthalten kein Passwort im Klartext. Trotzdem geheim halten: wer den'
            + ' Sitzungsschluessel hat, faelscht Sitzungen und braucht das Passwort nie.';
    if (src.kind === 'plain')
      msg += ' <b>Und <code>MAMAL_PASS_PLAIN</code> dabei loeschen</b> — sonst gewinnt weiter'
           + ' die Klartext-Variable.';
    return passwortPage(res, passwortBox('info', msg), 200);
  });
}

function sendFile(res, name) {
  fs.readFile(path.join(__dirname, name), (err, buf) => {
    if (err) { res.writeHead(404); return res.end(name + ' nicht gefunden'); }
    // v0.83: no-store wie bei i18n.js. Die Seite wird hier bei JEDEM Aufruf frisch
    //   von der Platte gelesen, der Browser hielt aber seine eigene alte Fassung --
    //   nach einem Update sah man am Telefon die vorige Oberflaeche und hielt das
    //   Update fuer fehlgeschlagen. Am Rechner half Strg+F5, auf dem iPhone gibt es
    //   das nicht. Ein Werkzeug, dessen Stand man nicht erzwingen kann, ist in
    //   genau dem Moment unbrauchbar, in dem eine Korrektur eilt.
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
                         'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

let authLatched = false;   // siehe unten: einmal true, immer true
function handler(req, res) {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end('bad url'); }
  if (!hostAllowed(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Verboten: Host nicht zugelassen (MAMAL_HOSTS).');
  }
  const p = u.pathname;

  // ── v0.70 Anmeldung ──────────────────────────────────────────────────────────────────
  // Ist ein Passwort gesetzt, gilt es fuer ALLES ausser der Anmeldeseite — auch auf
  // localhost. Ist keines gesetzt, laeuft alles wie bisher; der Start-Riegel unten sorgt
  // dafuer, dass der Server dann gar nicht erst nach aussen gebunden sein kann.
  // Die Aufnahme laeuft VOR der Anmeldung: sie hat ihr eigenes Token und keinen Browser.
  if (p === '/ingest') return handleIngest(req, res);
  // v0.72: Der Riegel rastet EIN. Sobald es irgendwann ein Passwort gab, bleibt die Anmeldung
  //   Pflicht — auch wenn die Konfiguration spaeter nicht mehr lesbar ist. Ohne das haette
  //   ein Ausfall der Quelle genau die falsche Richtung: das oeffentliche Cockpit stuende
  //   ohne Anmeldung offen, samt /passwort. Die Pruefung ist nur einseitig, damit der erste
  //   Start ohne Passwort weiter funktioniert und ein frisch gesetztes sofort greift.
  if (auth.isConfigured()) authLatched = true;
  if (authLatched) {
    if (p === '/login')  return handleLogin(req, res);
    if (p === '/logout') return handleLogout(req, res);
    if (!auth.validSession(auth.parseCookies(req)['mamal_sess'])) {
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      // Datenpfade bekommen 401 mit JSON, Seiten eine Weiterleitung. Sonst bekaeme das
      //   Dashboard HTML, wo es JSON erwartet, und zeigte stumm "keine Daten" an —
      //   genau die Art stiller Fehlanzeige, die hier schon einmal Tage gekostet hat.
      if (/^\/(state|accounts|journal|analytics|day|equity|trade|trades|cmd|shot)\b/.test(p)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'auth', login: '/login' }));
      }
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      return res.end();
    }
  }
  // Zustandsaendernde Aufrufe brauchen einen passenden Origin (CSRF). Bisher galt das nur
  // fuer /cmd/endday — mit Sitzungs-Cookies muss es fuer jeden nicht-lesenden Aufruf gelten.
  if (req.method !== 'GET' && req.method !== 'HEAD' && !originOk(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Origin nicht zugelassen.');
  }
  // Zugangsverwaltung. Steht hinter der Anmeldung, aber VOR den Datenpfaden: wer drin ist,
  // soll sein Passwort aendern koennen, ohne irgendwo eine Kommandozeile zu haben.
  if (p === '/passwort') return handlePasswort(req, res);

  const acct = (u.searchParams.get('acct') || '').replace(/\D/g, '');   // digits only (path injection ruled out)
  // serverPort = the ACTUAL port; state.port is only the EA input InpCockpitPort (display only)
  // v0.73-fix: relay mitschicken. Auf einem Relay lehnt /cmd/send JEDEN Befehl ab (die Datei
  //   kaeme in einem Container an, den kein MetaTrader liest). Ohne dieses Kennzeichen hat die
  //   Oberflaeche davon nichts gewusst und zeigte "Kaufen"/"Verkaufen" voll bedienbar an —
  //   am Handy der gefaehrlichst aussehende Knopf der Seite, und er konnte nie etwas ausloesen.
  // v0.91: `scan` sagt, WO dieser Server gesucht hat. Am 20.12. lief das Cockpit zwei
  //   Stunden unter dem falschen Windows-Benutzer, fand dessen leere Ordner und zeigte
  //   dieselbe Seite wie ein ausgeschaltetes MetaTrader: „warte auf MetaTrader“. Die
  //   Ursache stand nur in einer Zeile beim Start, die niemand mehr liest, wenn der
  //   Server als Dienst ohne Fenster laeuft. Zwei Zahlen hier trennen die beiden Faelle.
  // v0.96 (Luecke 5.10): openMaxArmMs geht mit, damit die Oberflaeche dieselbe Grenze
  //   sperrt, die der Server durchsetzt. Stuende die Zahl im Dashboard noch einmal, waeren
  //   es zwei Wahrheiten, die auseinanderlaufen, sobald eine von beiden angefasst wird.
  if (p === '/state')     return sendJson(res, { ok: true, state: readState(acct), ageMs: stateAgeMs(acct), openMaxArmMs: OPEN_MAX_ARM_MS, serverPort: PORT, srv: SRV_VER, relay: !!RELAY_ROOT, accounts: accountsList(),
                            scan: { dirs: allFilesDirs().length, first: currentFiles() || '' } });

  // v0.76: Kerzen fuer den Chart. Ohne sym das Symbol des Charts, auf dem der EA
  //   laeuft — das ist in aller Regel genau das, was gehandelt werden soll.
  if (p === '/series') {
    const st   = readState(acct);
    const qsy  = (st && st.quotes) ? Object.keys(st.quotes) : [];
    // v0.78-fix: Die Kursliste des EA bricht bei VIERZIG Symbolen der Marktuebersicht ab
    //   (SymbolsTotal-Schleife mit nq<40). Steht das gehandelte Symbol weiter hinten, fehlt
    //   ausgerechnet es — gemeldet wurde "unbekanntes Symbol XAUUSD", waehrend derselbe
    //   Zustand "symbol":"XAUUSD" sagte. Der Chart braucht die Kursliste aber gar nicht:
    //   WriteChartBars() liest iClose() direkt, fuer jedes Symbol. Also zaehlen hier auch
    //   das Chartsymbol und alle Symbole mit lebender Instanz als bekannt.
    const act  = (st && Array.isArray(st.active)) ? st.active : [];
    const syms = [];
    for (const x of qsy.concat(act, (st && st.symbol) ? [st.symbol] : []))
      if (x && syms.indexOf(x) < 0) syms.push(x);
    const sym  = safeSym(u.searchParams.get('sym') || (st && st.symbol) || syms[0] || '');
    const tf   = String(u.searchParams.get('tf') || 'M5').toUpperCase();
    if (!sym) return sendJson(res, { ok: false, error: 'kein Symbol — liefert der EA gerade Kurse?' });
    if (!TF_MIN[tf]) return sendJson(res, { ok: false, error: 'unbekannte Zeiteinheit ' + tf });
    // Ein erfundenes Symbol lieferte sonst ok:true mit leerer Liste — die Oberflaeche
    //   haette einen leeren Chart gezeigt statt zu sagen, dass es das Symbol nicht gibt.
    //   Nicht mehr notiert, aber frueher aufgezeichnet bleibt gueltig: ein geschlossener
    //   Markt steht nicht mehr in quotes, seine Historie aber sehr wohl.
    if (syms.indexOf(sym) < 0 && !fs.existsSync(barFile(acct, sym)))
      return sendJson(res, { ok: false, error: 'unbekanntes Symbol ' + sym, symbols: syms });
    const want = Math.min(500, Math.max(20, Number(u.searchParams.get('n')) || 200));
    // Erst fragen, dann schauen: beim ersten Aufruf liegt noch nichts vor, bei jedem
    //   weiteren frischt der Wunsch den Stempel auf und haelt den EA am Schreiben.
    const asked = askChart(acct, sym, tf, want);
    const ea = eaBars(acct, sym, tf, want);
    const body = { ok: true, sym, tf, tfs: Object.keys(TF_MIN), symbols: syms,
                   quote: (st && st.quotes && st.quotes[sym]) || null };
    if (ea && ea.bars.length) {
      return sendJson(res, Object.assign(body, { src: 'ea', bars: ea.bars,
                                                 loading: ea.loading, tzoff: ea.tzoff, digits: ea.digits }));
    }
    // Kein EA-Stand: der Rekorder springt ein. 'pending' sagt der Oberflaeche, dass
    //   gerade gefragt wurde — sie darf gleich nochmal nachsehen statt aufzugeben.
    return sendJson(res, Object.assign(body, { src: 'rec', bars: barsFor(acct, sym, tf, want),
                                               loading: !!(ea && ea.loading), pending: asked }));
  }
  if (p === '/accounts')  return sendJson(res, accountsList());
  // v0.45-fix (Verify): filter FIRST, cap AFTERWARDS. Before, slice(-80) cut into the raw data, so that
  // periodic INFO lines pushed real events out of the cockpit list.
  if (p === '/journal')   return sendJson(res, parseAll(acct)
    .filter(e => ['OPEN','CLOSE','CLOSE_MAN','BLOCKED'].includes(e.event)
              || /PROTECT/i.test(e.event || '')
              || /SPERRE|GESPERRT|Cooldown|Ziel|LOCK|LOCKED|target|cooldown/i.test(e.tag || ''))
    .slice(-120).reverse());
  if (p === '/analytics') return sendJson(res, analytics(acct));
  if (p === '/day')       return sendJson(res, dayDetail(u.searchParams.get('d') || '', acct));
  if (p === '/equity')    return sendJson(res, equitySeries(acct || (accountsList()[0] || {}).account || '', Number(u.searchParams.get('n')) || 2000));   // v0.39
  // v0.39: "Tag beenden" (end day) — writes the tighten-only command into the account's Files folder.
  // POST only; the worst abuse would be an ADDITIONAL lock (never a loosening) — tighten-only by design.
  // Content is BOM-free ASCII (latin1) — the EA prefix check "endday" relies on that.
  // ── v0.73: Befehle an den EA ─────────────────────────────────────────────────────────
  //
  // Eine Warteschlange statt der Ein-Platz-Datei: eine Zeile je Befehl, mit eigener Kennung.
  // Genau ein Schreiber je Datei — das Cockpit schreibt nur die Warteschlange, der EA nur die
  // Quittungen. Deshalb gibt es keinen Schreibkonflikt aufzuloesen.
  //
  // Die Liste der erlaubten Befehle steht HIER und nirgends sonst. Alles, was nicht
  // druntersteht, kommt gar nicht erst in die Datei: ein Kanal in ein Werkzeug, das Geld
  // bewegt, darf nichts durchreichen, was er nicht selbst benannt hat.
  if (p === '/cmd/send' || p === '/cmd/status') {
    if (RELAY_ROOT) return sendJson(res, { ok: false, error:
      'Diese Instanz ist ein Relay: der Befehl kaeme in einem Container an, den kein MetaTrader'
      + ' liest. Befehle gehen am Cockpit neben MT4 — nach dem Umzug auf eine Maschine ist das'
      + ' dasselbe Fenster.' });
    if (!acct) return sendJson(res, { ok: false, error: 'acct erforderlich' });
    const dir = dirForAccount(acct);
    if (!dir) return sendJson(res, { ok: false, error: 'Konto ' + acct + ' hat keinen Ordner.' });

    if (p === '/cmd/status') {
      const id = (u.searchParams.get('id') || '').replace(/[^a-z0-9]/gi, '').slice(0, 24);
      if (!id) return sendJson(res, { ok: false, error: 'id erforderlich' });
      return sendJson(res, Object.assign({ ok: true, id }, readAck(dir, id)));
    }

    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
    const cmd = (u.searchParams.get('cmd') || '').toLowerCase().replace(/[^a-z]/g, '');
    const def = CMDS[cmd];
    if (!def) return sendJson(res, { ok: false, error: 'Unbekannter Befehl.' });

    // Liefert dieses Konto ueberhaupt noch? Ein geschlossenes Terminal laesst seine
    //   cockpit.json liegen, der Ordner wird also weiter gefunden — der Befehl laege dann bis
    //   zu einer Viertelstunde scharf in einer Datei, die niemand liest, waehrend die
    //   Oberflaeche auf eine Quittung wartet, die nie kommt. Dieselbe Messlatte wie beim
    //   Vergessen eines Kontos, nur strenger: hier geht es um Sekunden, nicht um Tage.
    const age = stateAgeMs(acct);
    if (age === null || age > 20000) return sendJson(res, { ok: false, error:
      'Konto ' + acct + ' meldet sich gerade nicht' + (age === null ? '' : ' (zuletzt vor '
      + Math.round(age / 1000) + ' s)') + '. Laeuft MetaTrader, und ist der EA auf dem Chart aktiv?' });

    // Symbol: PRUEFEN und ablehnen, nicht zurechtschneiden. Ein stillschweigend veraendertes
    //   Symbol traefe ein anderes Instrument als gemeint — und das ist der teuerste Fehler,
    //   den dieser Kanal machen kann.
    const symRaw = (u.searchParams.get('sym') || '').trim();
    if (symRaw && !/^[^|\r\n]{1,32}$/.test(symRaw))
      return sendJson(res, { ok: false, error: 'Dieses Symbol ist nicht verwendbar.' });
    const sym = symRaw;
    // Zahlen: PRUEFEN und ablehnen, nicht zurechtschneiden - dieselbe Haltung wie beim
    //   Symbol fuenf Zeilen darueber, und aus demselben Grund. Das alte
    //   replace(/[^0-9.-]/g,'') hat aus "1,2345" die Zahl 12345 gemacht und aus einem
    //   deutsch formatierten Etikett "4.312,50" die Zahl 431250: ein Stop um
    //   Zehnerpotenzen daneben, erzeugt aus einer voellig sauberen Geste. Genau diese
    //   Zahl geht in CalcLot und bestimmt die Positionsgroesse.
    //   Ein einzelnes Komma wird geheilt (deutsche Tastatur), alles andere abgelehnt -
    //   ein Tausenderpunkt ergibt dann zwei Trenner und fliegt auf.
    const numArg = (raw, feld) => {
      const t = String(raw == null ? '' : raw).trim();
      if (!t) return { ok: true, v: '' };
      const v = t.replace(',', '.');                 // genau EINES, absichtlich
      if (t.length > 20 || !/^-?\d+(\.\d+)?$/.test(v)) return { ok: false, error:
        feld + ' ist keine einfache Zahl: "' + t.slice(0, 24) + '". Erwartet wird z. B.'
        + ' 1.2345 oder 1,2345 - ohne Tausenderpunkt und ohne Leerzeichen.' };
      return { ok: true, v: v };
    };
    const r1 = numArg(u.searchParams.get('a1'), def.arg || 'Der Wert');
    if (!r1.ok) return sendJson(res, { ok: false, error: r1.error });
    const r2 = numArg(u.searchParams.get('a2'), 'Der zweite Wert');
    if (!r2.ok) return sendJson(res, { ok: false, error: r2.error });
    const a1 = r1.v, a2 = r2.v;
    if (def.sym && !sym) return sendJson(res, { ok: false, error: 'Dieser Befehl braucht ein Symbol.' });
    if (def.arg && !a1)  return sendJson(res, { ok: false, error: 'Dieser Befehl braucht ' + def.arg + '.' });

    // Und kennt der EA dieses Symbol? Er veroeffentlicht die Marktuebersicht; steht es nicht
    //   darin, wuerde der Befehl in keiner der sechs Instanzen zustaendig sein und bis zum
    //   Verfall liegenbleiben. Aeltere EA-Staende liefern keine quotes — dann wird nicht
    //   geprueft, statt alles zu blockieren.
    if (def.sym) {
      const st = readState(acct) || {};
      const q = st.quotes || {};
      if (Object.keys(q).length && !q[sym])
        return sendJson(res, { ok: false, error: 'Der EA kennt das Symbol ' + sym
          + ' nicht (nicht in der Marktuebersicht). Bekannt sind: ' + Object.keys(q).slice(0, 12).join(', ') });
      // Und sitzt dort eine Instanz? Ohne eine waere niemand zustaendig: der Befehl laege bis
      //   zum Verfall in der Datei und wuerde nie quittiert.
      const act = Array.isArray(st.active) ? st.active : null;
      if (act && act.length && act.indexOf(sym) < 0)
        return sendJson(res, { ok: false, error: 'Auf ' + sym + ' laeuft keine EA-Instanz. '
          + 'Befehle gehen nur an Charts mit dem EA: ' + act.join(', ') });
    }

    // Wie alt ist die PREISINFORMATION, aus der dieses Niveau entstanden ist? Der Browser
    //   schickt eine OERTLICHE Differenz, also unabhaengig davon, ob seine Uhr mit der des
    //   Servers uebereinstimmt. Ein Niveau, das auf einem drei Sekunden alten Bild gesetzt
    //   wurde, darf keine zwei Minuten spaeter noch feuern.
    //   v0.74-Praezisierung: hier stand "Alter der Absicht". Die Abstandsleiter im
    //   Dashboard waehlt eine PUNKTZAHL und rechnet den Preis erst beim Druecken aus dem
    //   dann neuesten Kurs - sie schickt darum Bildalter + Haltedauer, nicht die Zeit seit
    //   dem Tippen. Das ist genau das, was der Satz oben verlangt: ein Abstand veraltet
    //   nicht, ein Preis schon. Der alte Weg ueber das Textfeld schickt weiterhin gar
    //   nichts und wird - wie unten beschrieben - nicht geprueft.
    //   Nur fuer Eroeffnungen: flat, closesym und be duerfen alt sein, die schliessen.
    //   Fehlt die Angabe (aeltere Oberflaeche), wird nicht geprueft statt alles zu sperren.
    if (def.opens) {
      const armed = Number(u.searchParams.get('armedms'));
      if (Number.isFinite(armed) && armed > OPEN_MAX_ARM_MS) return sendJson(res, { ok: false,
        error: 'Dieses Niveau ist ' + Math.round(armed / 1000) + ' s alt. Fuer eine Eroeffnung'
        + ' sind hoechstens ' + Math.round(OPEN_MAX_ARM_MS / 1000) + ' s zugelassen - setz es neu.' });
    }

    // Derselbe Griff darf nicht zwei Positionen ergeben. Der Browser erzeugt beim
    //   Scharflegen EINEN Schluessel und schickt ihn mit; wir bilden ihn auf DIESELBE
    //   Befehls-ID ab, statt eine neue zu erzeugen. Damit sind Doppeltipp, zweiter Tab,
    //   neu geladene Seite und ein abgespielter Request EINE Order.
    //   Warum hier und nicht im Browser: die Bremse CMDBUSY im Dashboard gilt nur
    //   innerhalb EINER Seite. Zwei Seiten wissen nichts voneinander, der Server schon.
    //   Die Verriegelung im EA greift nur gegen dieselbe ID - also muss die ID dieselbe sein.
    const keyRaw = (u.searchParams.get('key') || '').replace(/[^a-z0-9]/gi, '').slice(0, 32);
    let id = null;
    if (keyRaw) {
      const k = acct + '|' + cmd + '|' + (def.sym ? sym : '') + '|' + a1 + '|' + keyRaw;
      const now = Date.now();
      for (const [kk, vv] of cmdKeys) if (now - vv.at > CMD_KEY_TTL_MS) cmdKeys.delete(kk);
      const seen = cmdKeys.get(k);
      if (seen) return sendJson(res, { ok: true, id: seen.id, cmd, sym: def.sym ? sym : '',
        opens: !!def.opens, deduped: true });
      id = now.toString(36) + Math.random().toString(36).slice(2, 6);
      cmdKeys.set(k, { id: id, at: now });
    } else {
      id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    }
    try { appendCmd(dir, id, cmd, def.sym ? sym : '', a1, a2); }
    catch (e) { return sendJson(res, { ok: false, error: 'Konnte den Befehl nicht ablegen: ' + e.message }); }
    return sendJson(res, { ok: true, id, cmd, sym: def.sym ? sym : '', opens: !!def.opens });
  }

  // v0.72: Konto vergessen. POST, damit es nicht aus Versehen ueber einen Link passiert; der
  // allgemeine Origin-Riegel oben deckt CSRF ab.
  if (p === '/cmd/forget') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
    if (!acct) { res.writeHead(400); return res.end('acct erforderlich'); }
    const entry = accountsList().find(a => String(a.account) === String(acct));
    if (!entry) return sendJson(res, { ok: false, error: 'Konto ' + acct + ' steht gar nicht in der Liste.' });
    // Ein Konto, das noch liefert, zu vergessen waere folgenlos: der Agent legt es in Sekunden
    //   wieder an. Lieber sagen warum, als etwas tun, das sich selbst rueckgaengig macht.
    if (entry.ageMs < LIVE_MS) {
      const min = Math.max(1, Math.round(entry.ageMs / 60000));
      return sendJson(res, { ok: false, error: 'Konto ' + acct + ' liefert noch Daten (zuletzt vor '
        + (entry.ageMs < 60000 ? 'unter einer Minute' : min + ' min') + '). Erst wenn seit 10 Minuten'
        + ' nichts mehr kommt, laesst es sich vergessen — sonst ist es gleich wieder da.' });
    }

    let geloescht = [];
    if (RELAY_ROOT) {
      const dir = dirForAccount(acct);
      // Nur ein unmittelbares Unterverzeichnis der Relay-Wurzel. acct ist bereits auf Ziffern
      //   beschraenkt; diese zweite Pruefung haengt nicht daran, sondern am wirklichen Pfad.
      const rootAbs = path.resolve(RELAY_ROOT);
      if (dir && path.resolve(path.dirname(dir)) === rootAbs && path.resolve(dir) !== rootAbs) {
        try { fs.rmSync(dir, { recursive: true, force: true }); geloescht.push('Daten'); }
        catch (e) { return sendJson(res, { ok: false, error: 'Loeschen fehlgeschlagen: ' + e.message }); }
        try { if (fs.existsSync(equityFile(acct))) { fs.rmSync(equityFile(acct)); geloescht.push('Equity-Verlauf'); } }
        catch (e) { /* die Reihe ist Beiwerk; der Ordner ist weg, das zaehlt */ }
      }
    }

    const hidden = readHidden();
    hidden[String(acct)] = Date.now();
    try { writeHidden(hidden); }
    catch (e) { return sendJson(res, { ok: false, error: 'Konnte die Liste nicht merken: ' + e.message }); }

    return sendJson(res, { ok: true, account: String(acct), geloescht,
      hinweis: geloescht.length
        ? 'Konto ' + acct + ' entfernt: ' + geloescht.join(' und ') + ' geloescht.'
        : 'Konto ' + acct + ' ausgeblendet. Die Dateien bleiben liegen — hier laufen echte'
          + ' MetaTrader-Ordner, in denen dieser Server nichts loescht.' });
  }

  if (p === '/cmd/endday') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
    // v0.72: Im Relay-Modus landet die Befehlsdatei in einem Container, in den kein
    //   MetaTrader hineinsieht — der Agent neben MT4 sendet ausschliesslich nach oben und
    //   holt nichts ab. Bis es einen Rueckweg gibt, ist das hier wirkungslos, und frueher
    //   meldete das Dashboard darauf trotzdem Erfolg: man hielt sich fuer gesperrt und war
    //   es nicht. Von allen Fehlern in einem Risikowerkzeug ist das der schlimmste.
    if (RELAY_ROOT) return sendJson(res, { ok: false, error:
      'Diese Instanz ist ein Relay: der Befehl kaeme in einem Container an, den kein MetaTrader'
      + ' liest. Die Selbstsperre bitte am Cockpit neben MT4 setzen oder im Panel. Sobald der'
      + ' Rueckweg mit Quittung steht, geht es auch von hier.' });
    // v0.72: Die zweite, auf localhost festgenagelte Origin-Pruefung ist hier RAUS. Sie war
    //   seit v0.70 doppelt — der allgemeine Riegel weiter oben prueft den Origin fuer jeden
    //   nicht-lesenden Aufruf gegen MAMAL_HOSTS — und auf einer gehosteten Instanz war sie
    //   schlicht falsch: dort lautet der Origin https://<dienst>.up.railway.app, nie
    //   http://localhost:8730. Ergebnis war ein Knopf "Tag beenden", der am Telefon
    //   stillschweigend nichts tat.
    // v0.39-fix (Verify): account mandatory — otherwise the lock could land in the WRONG account with 2 live
    // writing terminals (the currentFiles fallback flips between polls).
    if (!acct) { res.writeHead(400); return res.end('acct erforderlich'); }
    const d = dirForAccount(acct);
    if (!d) { res.writeHead(404); return res.end('Konto nicht gefunden'); }
    try { fs.writeFileSync(path.join(d, 'mamal_cmd.txt'), 'endday ' + Date.now(), 'latin1'); }
    catch (e) { res.writeHead(500); return res.end('Schreiben fehlgeschlagen'); }
    return sendJson(res, { ok: true });
  }
  // v0.62: serve a screenshot. File name strictly checked (only Mamal_<ticket>_<day>_<time>.png),
  // so that NO other path can ever be read this way.
  if (p.startsWith('/shot/')) {
    const name = decodeURIComponent(p.slice(6));
    if (!/^Mamal_\d+_[a-z0-9]+_\d+\.png$/i.test(name)) { res.writeHead(400); return res.end('ungueltiger Name'); }
    const dir = dirForAccount(acct) || currentFiles();
    if (!dir) { res.writeHead(404); return res.end('kein Ordner'); }
    return fs.readFile(path.join(dir, name), (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Bild fehlt'); }
      // private: der Inhalt liegt hinter der Anmeldung und darf nur im Browser des
      //   Angemeldeten liegen, nicht in einem geteilten Zwischenspeicher unterwegs.
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' });
      res.end(buf);
    });
  }
  // v0.62: trade file — everything about ONE ticket: entry, SL/TP moves, result,
  // screenshots and an automatically formulated summary.
  if (p === '/trade') return sendJson(res, tradeDossier((u.searchParams.get('ticket') || '').replace(/\D/g, ''), acct));
  if (p === '/trades') return sendJson(res, tradeList(acct));

    // v0.88: Plan-Haken lesen und setzen. Bewusst KEIN Weg ueber den Befehlskanal:
    //   das hier ist eine Notiz des Nutzers ueber sich selbst und keine Anweisung an
    //   den EA. Der Kanal, der Geld bewegt, bleibt auf seine acht Befehle beschraenkt.
    // Ohne ?acct gilt dasselbe wie bei /state: das Konto, das gerade LIEFERT. Sonst
    //   haetten Haken und Positionen verschiedene Besitzer, sobald die Oberflaeche die
    //   Kontonummer noch nicht kennt -- und das faellt erst Wochen spaeter auf.
    const tacct = acct || String(((readState(acct) || {}).account) || '');
    // v0.89: Marktlage lesen und die Beobachtungsliste setzen.
    if (p === '/scan') {
      const want = (u.searchParams.get('syms') || '').split('|').map(x => x.trim()).filter(Boolean);
      // Die Liste geht bei JEDER Abfrage mit hinaus: der Stempel darin ist das Zeichen
      //   an den EA, dass jemand hinsieht. Hoert das Cockpit auf zu fragen, hoert der
      //   EA nach zehn Minuten von selbst auf zu rechnen.
      if (want.length) scanAsk(acct, want);
      return sendJson(res, Object.assign({ asked: want.length }, readScan(acct)));
    }
    if (p === '/tags') return sendJson(res, { ok: true, acct: tacct, tags: readTags(tacct) });
    if (p === '/tag') {
      if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
      if (!tacct) return sendJson(res, { ok: false, error: 'kein Konto' });
      const tk = (u.searchParams.get('ticket') || '').replace(/\D/g, '').slice(0, 18);
      const v  = (u.searchParams.get('v') || '').replace(/[^a-z]/g, '');
      if (!tk) return sendJson(res, { ok: false, error: 'ticket erforderlich' });
      if (v !== 'plan' && v !== 'off' && v !== 'skip' && v !== 'clear')
        return sendJson(res, { ok: false, error: 'v muss plan, off, skip oder clear sein' });
      // v0.89: die Marktlage im Augenblick des Einstiegs, kompakt: "M1:1@0.42,M5:-1@0.48".
      //   Sie wird nur MITGESCHRIEBEN, nicht ausgewertet. Erst wenn genug Trades
      //   zusammengekommen sind, laesst sich sagen, wie oft ein Hinweis bei DIESEM
      //   Nutzer aufging -- und bis dahin soll hier auch keine Zahl so tun als ob.
      const ctx = (u.searchParams.get('ctx') || '').replace(/[^A-Za-z0-9:.,@+-]/g, '').slice(0, 160);
      const o = readTags(tacct);
      if (v === 'clear') delete o[tk];
      else o[tk] = ctx ? { v: v, t: Date.now(), ctx: ctx } : { v: v, t: Date.now() };
      try { writeTags(tacct, o); }
      catch (e) { return sendJson(res, { ok: false, error: 'nicht speicherbar: ' + e.message }); }
      return sendJson(res, { ok: true, ticket: tk, v: v });
    }
  if (p === '/trade.html') return sendFile(res, 'trade.html');
  // v0.53: Uebersetzungstabelle (de/en/fa). v0.73: dazu i18napply.js, das t()
  //   fuer die Nebenseiten mitbringt -- die luden die Tabelle vorher gar nicht
  //   und waren deutsch, mit englischen Einsprengseln. Feste Erlaubnisliste,
  //   kein aus dem Pfad gebauter Dateiname: sonst waere das hier ein Leseloch
  //   in den ganzen Ordner.
  if (p === '/i18n.js' || p === '/i18napply.js' || p === '/regeln.js') {
    const file = p.slice(1);
    return fs.readFile(path.join(__dirname, file), (err, buf) => {
      if (err) { res.writeHead(404); return res.end(file + ' fehlt'); }
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  }
  if (p === '/regeln.html') return sendFile(res, 'regeln.html');   // v0.74: Regeln in einfacher Sprache
  if (p === '/day.html')    return sendFile(res, 'day.html');
  if (p === '/report.html') return sendFile(res, 'report.html');   // v0.39: druckbarer Wochen-Report
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (p === '/' || p === '/index.html') return sendFile(res, 'dashboard.html');
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  return res.end('404 — nicht gefunden');
}

// ── v0.71 Push-Agent ───────────────────────────────────────────────────────────────────
// Laeuft dort, wo MT4 laeuft, und schiebt den Zustand zum Relay. Der EA bleibt dadurch
// DLL-frei und ohne Netzwerkcode: den Weg nach draussen geht Node, nicht MQL4.
// Derselbe MAMAL_INGEST_TOKEN steht auf beiden Seiten — hier zum Senden, dort zum Pruefen.
const PUSH_URL = process.env.MAMAL_PUSH_URL || '';
const PUSH_SEC = Math.max(2, Number(process.env.MAMAL_PUSH_SEC) || 5);

function postJson(urlStr, obj, cb) {
  let u; try { u = new URL(urlStr); } catch (e) { return cb(new Error('MAMAL_PUSH_URL ist keine URL')); }
  const body = Buffer.from(JSON.stringify(obj));
  const mod = u.protocol === 'https:' ? https : http;
  const rq = mod.request({
    hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': body.length,
               'X-Mamal-Token': INGEST_TOKEN },
    timeout: 15000,
  }, (rs) => {
    let out = '';
    rs.setEncoding('utf8');
    rs.on('data', (c) => { if (out.length < 4096) out += c; });
    rs.on('end', () => {
      let j = null; try { j = JSON.parse(out); } catch (e) {}
      cb(null, rs.statusCode, j);
    });
  });
  rq.on('timeout', () => rq.destroy(new Error('Zeitueberschreitung')));
  rq.on('error', cb);
  rq.end(body);
}

function startPushLoop() {
  if (!PUSH_URL) return;
  if (!INGEST_TOKEN) {
    console.error('  MAMAL_PUSH_URL gesetzt, aber MAMAL_INGEST_TOKEN fehlt — es wird nichts gesendet.');
    return;
  }
  const lastJ = new Map();   // Konto -> Signatur des zuletzt uebertragenen Journals
  let quiet = false;         // Fehler einmal melden, nicht alle paar Sekunden
  const tick = () => {
    for (const a of accountsList()) {
      const dir = dirForAccount(a.account);
      if (!dir) continue;
      const state = readState(a.account);
      if (!state) continue;
      const payload = { account: a.account, state };
      // Die Quellzeit mitschicken, damit das Relay das Alter der Daten kennt und nicht den
      //   Zeitpunkt der Uebertragung. Sonst sieht drueben jedes Konto taufrisch aus.
      try { payload.mtimeMs = fs.statSync(path.join(dir, 'mamal_cockpit.json')).mtimeMs; } catch (e) {}
      // Das Journal ist gross und aendert sich selten — nur bei echter Aenderung mitschicken.
      try {
        const jf = path.join(dir, 'MamalTrading_Journal.csv');
        const st = fs.statSync(jf);
        const sig = st.size + ':' + st.mtimeMs;
        if (lastJ.get(a.account) !== sig) {
          payload.journal = fs.readFileSync(jf, 'latin1');
          lastJ.set(a.account, sig);
        }
      } catch (e) { /* kein Journal -> nur der Zustand */ }
      postJson(PUSH_URL, payload, (err, code, reply) => {
        if (err || code >= 400) {
          // Schlug ein Lauf MIT Journal fehl, muss es erneut mit — sonst fehlt es drueben
          //   bis zur naechsten Aenderung, und die kann Stunden entfernt sein.
          if (payload.journal) lastJ.delete(a.account);
          if (!quiet) { quiet = true; console.error('  Push fehlgeschlagen: ' + (err ? err.message : 'HTTP ' + code)); }
          return;
        }
        // Das Relay sagt, ob es das Journal hat. Nach einem Container-Neustart ist das
        //   Verzeichnis leer — dann Marker loeschen, damit der naechste Lauf es mitschickt.
        if (reply && reply.hasJournal === false) lastJ.delete(a.account);
        if (quiet) { quiet = false; console.log('  Push laeuft wieder.'); }
      });
    }
  };
  setInterval(tick, PUSH_SEC * 1000);
  tick();
}

// ── v0.70: fail-closed. Nach aussen binden nur mit Passwort, zugelassenem Hostnamen und
// TLS. Das Cockpit liefert Kontodaten und nimmt Befehle entgegen — lieber gar nicht
// starten als ungeschuetzt erreichbar sein. Dieselbe Haltung wie im EA.
if (!IS_LOCAL_BIND) {
  const problems = [];
  if (!auth.isConfigured())
    problems.push('kein Passwort gesetzt   ->  node server.js --set-password\n'
                + '                             bei einem Hoster ohne Kommandozeile:\n'
                + '                             MAMAL_PASS_PLAIN=<Passwort, min. 10 Zeichen>');
  if (!EXTRA_HOSTS.length)
    problems.push('kein Hostname erlaubt   ->  MAMAL_HOSTS=cockpit.example.com  (DNS-Rebinding-Schutz)');
  if (!USE_TLS && !TRUST_PROXY && !/^(1|true|yes)$/i.test(process.env.MAMAL_ALLOW_PLAINTEXT || ''))
    problems.push('kein TLS                ->  MAMAL_TLS_CERT und MAMAL_TLS_KEY setzen,\n'
                + '                             hinter Railway/Proxy: MAMAL_TRUST_PROXY=1,\n'
                + '                             oder bewusst MAMAL_ALLOW_PLAINTEXT=1');
  if (problems.length) {
    console.error('\n  MAMAL_BIND=' + BIND + ' macht das Cockpit ueber das Netz erreichbar.');
    console.error('  Es zeigt Kontodaten und nimmt Befehle entgegen. Start abgebrochen:\n');
    for (const x of problems) console.error('   - ' + x);
    console.error('\n  Empfehlung statt oeffentlicher Freigabe: ein privates Netz (Tailscale/WireGuard).');
    console.error('  Dann MAMAL_BIND auf die Adresse in diesem Netz, MAMAL_HOSTS auf dessen Namen.\n');
    process.exit(1);
  }
}

const server = USE_TLS
  ? https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, handler)
  : http.createServer(handler);

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} ist belegt. Laeuft das Cockpit schon? Sonst: MAMAL_PORT=8731 node server.js\n`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, BIND, () => {
  console.log('\n  Mamal-Trading Cockpit v' + SRV_VER + ' laeuft');
  console.log('  → ' + SCHEME + '://' + (IS_LOCAL_BIND ? 'localhost' : (EXTRA_HOSTS[0] || BIND)) + ':' + PORT);
  if (auth.isConfigured()) {
    const src = auth.configSource();
    const from = { plain: 'MAMAL_PASS_PLAIN (Klartext!)', file: auth.CONFIG,
                   env: 'MAMAL_PASS_HASH/_SALT' }[src.kind] || '?';
    console.log('  Anmeldung: aktiv — Passwort aus ' + from);
    if (src.kind === 'plain')
      console.log('  WARNUNG: Klartext-Passwort in der Variablenliste. Unter /passwort ein'
                + ' richtiges setzen und MAMAL_PASS_PLAIN loeschen.');
    if (!src.canWrite)
      console.log('  Hinweis: /passwort kann hier nichts speichern (MAMAL_CONFIG fehlt) und gibt'
                + ' stattdessen die Variablen aus.');
  } else {
    console.log('  Anmeldung: AUS (nur localhost moeglich) — setzen: node server.js --set-password');
  }
  const pp = auth.plainProblem();
  if (pp) console.log('  WARNUNG: ' + pp);
  if (!IS_LOCAL_BIND && !USE_TLS && !TRUST_PROXY) console.log('  WARNUNG: ohne TLS — Passwort und Daten gehen im Klartext ueber das Netz.');
  if (TRUST_PROXY) console.log('  TLS wird vom vorgelagerten Dienst beendet (MAMAL_TRUST_PROXY=1).');
  if (RELAY_ROOT) console.log('  Relay-Modus: Daten kommen per POST /ingest nach ' + RELAY_ROOT);
  if (PUSH_URL)   console.log('  Push an ' + PUSH_URL + ' alle ' + PUSH_SEC + ' s');
  startPushLoop();
  const dirs = allFilesDirs();
  console.log('  Ordner (' + dirs.length + '): ' + (currentFiles() || '— keiner gefunden'));
  const accts = accountsList();
  if (accts.length) console.log('  Konten: ' + accts.map(a => a.account).join(', '));
  if (stateAgeMs('') === null) {
    console.log('  Note: no mamal_cockpit.json yet — needs MT4 + the EA with InpCockpit=true.');
  }
  console.log('');
  // v0.38: MAMAL_QUIETSTART=1 (autostart) -> NO browser popup at boot;
  // the cockpit click in the EA (trigger file) still opens it.
  const quiet = /^(1|true|yes)$/i.test(process.env.MAMAL_QUIETSTART || '');
  if (!quiet) openBrowser();
});
