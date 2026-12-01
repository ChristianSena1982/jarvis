const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const APPS_SCRIPT_EXEC_URL = (process.env.APPS_SCRIPT_EXEC_URL || '').trim();
const BRIDGE_TOKEN = (process.env.BRIDGE_TOKEN || '').trim();
const JARVIS_SECRET_KEY = (process.env.JARVIS_SECRET_KEY || '1212').trim();
const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

let sock = null;
let latestQr = '';
let connectionStatus = 'STARTING';
let connectedPhone = '';
let isStartingSocket = false;
let isResettingSession = false;
let reconnectTimer = null;
let backupTimer = null;
let qrCycleCount = 0;
let auth401Count = 0;
let last401At = 0;
const MAX_QR_CYCLES = 5;
const MAX_401_RESETS = 2;
const waLogs = [];

function pushWaLog(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level: String(level || 'INFO').toUpperCase(),
    message: String(message || '').trim(),
    ...meta
  };
  waLogs.push(entry);
  if (waLogs.length > 60) {
    waLogs.shift();
  }
  console.log(`[WA:${entry.level}] ${entry.message}`);
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(delayMs = 3500) {
  if (reconnectTimer || isResettingSession) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delayMs);
}

async function forwardToAppsScript(payload) {
  if (!APPS_SCRIPT_EXEC_URL) {
    pushWaLog('WARN', 'APPS_SCRIPT_EXEC_URL non impostato su Render.');
    return null;
  }

  const bodyWithAuth = {
    ...payload,
    authKey: payload.authKey || JARVIS_SECRET_KEY
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(APPS_SCRIPT_EXEC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(bodyWithAuth),
        redirect: 'follow'
      });
      const text = await resp.text();
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        pushWaLog('ERROR', `Risposta non JSON da Apps Script (HTTP ${resp.status}): ${text.slice(0, 180)}`);
        return null;
      }
    } catch (err) {
      pushWaLog('ERROR', `Tentativo ${attempt} verso Apps Script fallito: ${err.message}`);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  return null;
}

function hasLocalCreds() {
  return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
}

async function restoreAuthFromAppsScript(force = false) {
  if (!APPS_SCRIPT_EXEC_URL) return;
  if (!force && hasLocalCreds()) {
    pushWaLog('INFO', 'Credenziali locali già presenti, salto il ripristino da Apps Script.');
    return;
  }

  try {
    const json = await forwardToAppsScript({ action: 'whatsapp_session', subAction: 'load' });
    if (json && json.ok && json.files && Object.keys(json.files).length > 0) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      for (const [name, content] of Object.entries(json.files)) {
        const safeName = path.basename(name);
        fs.writeFileSync(path.join(AUTH_DIR, safeName), Buffer.from(String(content), 'base64'));
      }
      pushWaLog('INFO', 'Sessione WhatsApp ripristinata da Apps Script (' + Object.keys(json.files).length + ' file).');
    }
  } catch (err) {
    pushWaLog('ERROR', 'Errore ripristino sessione: ' + err.message);
  }
}

function collectAuthFilesBase64() {
  if (!fs.existsSync(AUTH_DIR)) return {};
  const files = {};
  const names = fs.readdirSync(AUTH_DIR).sort();
  for (const name of names) {
    const full = path.join(AUTH_DIR, name);
    if (fs.statSync(full).isFile()) {
      files[name] = fs.readFileSync(full).toString('base64');
    }
  }
  return files;
}

async function backupAuthToAppsScript() {
  if (!APPS_SCRIPT_EXEC_URL || !fs.existsSync(AUTH_DIR) || connectionStatus !== 'CONNECTED') return;
  try {
    const files = collectAuthFilesBase64();
    const entries = Object.entries(files);
    if (entries.length === 0) return;

    const batchSize = 15;
    for (let i = 0; i < entries.length; i += batchSize) {
      const chunk = Object.fromEntries(entries.slice(i, i + batchSize));
      await forwardToAppsScript({
        action: 'whatsapp_session',
        subAction: 'save',
        resetFirst: i === 0,
        files: chunk
      });
    }
    pushWaLog('INFO', 'Sessione WhatsApp salvata su Apps Script (' + entries.length + ' file).');
  } catch (err) {
    pushWaLog('ERROR', 'Errore backup sessione: ' + err.message);
  }
}

function scheduleAuthBackup(delayMs = 2500) {
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(() => {
    backupTimer = null;
    backupAuthToAppsScript();
  }, delayMs);
}

async function wipeAuthSession({ clearRemote = true, allowNewQr = true } = {}) {
  if (isResettingSession) return;
  isResettingSession = true;

  try {
    clearReconnectTimer();
    if (backupTimer) {
      clearTimeout(backupTimer);
      backupTimer = null;
    }

    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (e) {}
      sock = null;
    }

    latestQr = '';
    connectedPhone = '';
    qrCycleCount = 0;

    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }

    if (clearRemote) {
      await forwardToAppsScript({
        action: 'whatsapp_session',
        subAction: 'save',
        resetFirst: true,
        files: {}
      });
    }

    if (allowNewQr) {
      connectionStatus = 'STARTING';
      isStartingSocket = false;
      await startWhatsApp();
    } else {
      connectionStatus = 'LOGGED_OUT';
    }
  } finally {
    isResettingSession = false;
  }
}

async function transcribeAudioMessage(msg) {
  const audioMsg = msg.message?.audioMessage;
  if (!audioMsg) return '';

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage
      }
    );
    if (!buffer || buffer.length === 0) return '';

    const base64Audio = Buffer.from(buffer).toString('base64');
    const mimeType = (audioMsg.mimetype || 'audio/ogg; codecs=opus').split(';')[0].trim();

    const tr = await forwardToAppsScript({
      action: 'transcribe',
      base64Audio,
      mimeType,
      source: 'whatsapp_voice'
    });

    if (tr && tr.ok && tr.text) {
      return String(tr.text).trim();
    }
    return '';
  } catch (err) {
    pushWaLog('ERROR', 'Errore download/trascrizione vocale WA: ' + err.message);
    return '';
  }
}

async function waitForQrOrConnection(maxWaitMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (latestQr || connectionStatus === 'CONNECTED') break;
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function startWhatsApp() {
  if (isStartingSocket || isResettingSession) return;
  isStartingSocket = true;
  clearReconnectTimer();

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (e) {}
      sock = null;
    }

    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const fetched = await fetchLatestBaileysVersion();
      version = fetched.version;
    } catch (_) {
      version = [2, 3000, 1015901307];
    }

    if (connectionStatus !== 'CONNECTED') {
      connectionStatus = 'STARTING';
    }

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['JARVIS Core', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      if (connectionStatus === 'CONNECTED') {
        scheduleAuthBackup(2500);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQr = qr;
        connectionStatus = 'QR_READY';
        pushWaLog('INFO', 'Nuovo QR code WhatsApp generato.');
      }

      if (connection === 'open') {
        latestQr = '';
        qrCycleCount = 0;
        auth401Count = 0;
        connectionStatus = 'CONNECTED';
        connectedPhone = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : '';
        pushWaLog('INFO', 'WhatsApp connesso: ' + (connectedPhone || 'numero attivo'));
        scheduleAuthBackup(1500);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || 'chiusura socket';
        pushWaLog('WARN', 'Connessione WhatsApp chiusa. Codice: ' + (statusCode || 'sconosciuto') + ' | Motivo: ' + reason);

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          const now = Date.now();
          if (now - last401At < 60000) {
            auth401Count += 1;
          } else {
            auth401Count = 1;
          }
          last401At = now;

          if (auth401Count > MAX_401_RESETS) {
            connectionStatus = 'LOGGED_OUT';
            connectedPhone = '';
            latestQr = '';
            pushWaLog('WARN', 'Troppi errori 401 consecutivi. Premi "Reset QR" per riprovare.');
            return;
          }

          pushWaLog('WARN', `Errore 401/loggedOut (${auth401Count}/${MAX_401_RESETS}): pulizia sessione e rigenerazione QR...`);
          await wipeAuthSession({ clearRemote: true, allowNewQr: true });
          return;
        }

        if (statusCode === 408 || /qr refs attempts ended/i.test(reason)) {
          qrCycleCount += 1;
          latestQr = '';
          if (qrCycleCount >= MAX_QR_CYCLES) {
            connectionStatus = 'QR_EXPIRED';
            pushWaLog('WARN', 'QR scaduto dopo più tentativi. Usa /reset-qr per rigenerare.');
            return;
          }
          connectionStatus = 'STARTING';
          scheduleReconnect(2000);
          return;
        }

        connectionStatus = 'DISCONNECTED';
        scheduleReconnect(3500);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;
          const remoteJid = msg.key.remoteJid || '';
          if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

          const phone = remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/@lid$/, '');
          const contactName = (msg.pushName || '').trim();

          let text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            ''
          ).trim();

          let isVoice = false;
          if (!text && msg.message.audioMessage) {
            isVoice = true;
            text = await transcribeAudioMessage(msg);
          }

          let base64Image = '';
          let imageMimeType = '';
          let isImage = false;
          if (msg.message.imageMessage) {
            isImage = true;
            try {
              const imgBuffer = await downloadMediaMessage(
                msg,
                'buffer',
                {},
                {
                  logger: pino({ level: 'silent' }),
                  reuploadRequest: sock.updateMediaMessage
                }
              );
              if (imgBuffer && imgBuffer.length > 0) {
                base64Image = Buffer.from(imgBuffer).toString('base64');
                imageMimeType = (msg.message.imageMessage.mimetype || 'image/jpeg').split(';')[0].trim();
              }
            } catch (errImg) {
              pushWaLog('ERROR', 'Errore download foto WA: ' + errImg.message);
            }
            if (!text) {
              text = 'L’utente ha inviato una foto senza testo aggiuntivo.';
            }
          }

          if (!text && !base64Image) continue;

          pushWaLog(
            'INBOUND',
            `Da ${contactName || phone} (${remoteJid}) [${isImage ? 'FOTO' : (isVoice ? 'VOCALE' : 'TESTO')}]: "${text}"`,
            { phone, contactName, remoteJid }
          );

          const data = await forwardToAppsScript({
            action: 'whatsapp_inbound',
            phone,
            remoteJid,
            contactName,
            message: text,
            isVoice,
            isImage,
            base64Image,
            imageMimeType,
            source: 'baileys_bridge'
          });

          pushWaLog(
            'INFO',
            `Risposta Apps Script: ok=${Boolean(data && data.ok)} auto=${Boolean(data && data.autoReplyEnabled)} replyLen=${data && data.reply ? String(data.reply).length : 0}`
          );

          if (data && data.ok && data.autoReplyEnabled && data.reply && sock) {
            await sock.sendMessage(remoteJid, { text: String(data.reply) });
            pushWaLog('OUTBOUND', `Risposta inviata a ${remoteJid}: "${String(data.reply).slice(0, 140)}"`, { phone });
          } else if (!data && sock) {
            const fallbackReply = `Ciao${contactName ? ' ' + contactName : ''}, ho ricevuto il tuo messaggio ma il collegamento con Apps Script non ha risposto in tempo. Riprova tra qualche secondo.`;
            await sock.sendMessage(remoteJid, { text: fallbackReply });
            pushWaLog('OUTBOUND', `Fallback inviato a ${remoteJid}`, { phone });
          }
        } catch (errMsg) {
          pushWaLog('ERROR', 'Errore gestione messaggio in ingresso: ' + errMsg.message);
        }
      }
    });
  } catch (err) {
    pushWaLog('ERROR', 'Errore avvio WhatsApp: ' + err.message);
    scheduleReconnect(4000);
  } finally {
    isStartingSocket = false;
  }
}

function checkAuth(req, res) {
  if (!BRIDGE_TOKEN) return true;
  const token = req.headers['x-bridge-token'] || req.query.token || '';
  if (token !== BRIDGE_TOKEN) {
    res.status(401).json({ ok: false, error: 'Token non valido' });
    return false;
  }
  return true;
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'JARVIS WhatsApp Bridge', status: connectionStatus, phone: connectedPhone });
});

app.get('/qr', async (req, res) => {
  if (!checkAuth(req, res)) return;

  if (connectionStatus !== 'CONNECTED') {
    if (connectionStatus === 'LOGGED_OUT' || connectionStatus === 'QR_EXPIRED') {
      auth401Count = 0;
      await wipeAuthSession({ clearRemote: true, allowNewQr: true });
    } else if (!latestQr && !isStartingSocket && !isResettingSession) {
      qrCycleCount = 0;
      startWhatsApp();
    }
    if (!latestQr) {
      await waitForQrOrConnection(15000);
    }
  }

  res.json({
    ok: true,
    connected: connectionStatus === 'CONNECTED',
    status: connectionStatus,
    phone: connectedPhone,
    qr: latestQr || ''
  });
});

app.get('/logs', (req, res) => {
  if (!checkAuth(req, res)) return;
  const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 60);
  res.json({
    ok: true,
    connected: connectionStatus === 'CONNECTED',
    status: connectionStatus,
    phone: connectedPhone,
    logs: waLogs.slice(-limit)
  });
});

app.post('/reconnect', async (req, res) => {
  if (!checkAuth(req, res)) return;
  try {
    qrCycleCount = 0;
    auth401Count = 0;
    connectionStatus = 'STARTING';
    await restoreAuthFromAppsScript(true);
    isStartingSocket = false;
    await startWhatsApp();
    await waitForQrOrConnection(12000);
    return res.json({
      ok: true,
      connected: connectionStatus === 'CONNECTED',
      status: connectionStatus,
      phone: connectedPhone,
      qr: latestQr || ''
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

async function handleResetQr(req, res) {
  if (!checkAuth(req, res)) return;
  try {
    auth401Count = 0;
    await wipeAuthSession({ clearRemote: true, allowNewQr: true });
    await waitForQrOrConnection(15000);

    return res.json({
      ok: true,
      connected: connectionStatus === 'CONNECTED',
      status: connectionStatus,
      phone: connectedPhone,
      qr: latestQr || ''
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}

app.post('/reset-qr', handleResetQr);
app.get('/reset-qr', handleResetQr);

app.get('/status', (req, res) => {
  if (!checkAuth(req, res)) return;
  res.json({
    ok: true,
    connected: connectionStatus === 'CONNECTED',
    status: connectionStatus,
    phone: connectedPhone,
    hasQr: Boolean(latestQr)
  });
});

app.post('/send', async (req, res) => {
  if (!checkAuth(req, res)) return;
  try {
    if (!sock || connectionStatus !== 'CONNECTED') {
      return res.status(409).json({ ok: false, error: 'WhatsApp non connesso' });
    }
    const rawPhone = String(req.body.phone || '').replace(/\D/g, '');
    const text = String(req.body.reply || req.body.message || '').trim();
    if (!rawPhone || !text) {
      return res.status(400).json({ ok: false, error: 'phone e message/reply sono obbligatori' });
    }
    await sock.sendMessage(rawPhone + '@s.whatsapp.net', { text });
    pushWaLog('OUTBOUND', `Invio manuale a ${rawPhone}: "${text.slice(0, 140)}"`, { phone: rawPhone });
    return res.json({ ok: true, phone: rawPhone });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, async () => {
  pushWaLog('INFO', 'JARVIS WhatsApp Bridge attivo sulla porta ' + PORT);
  await restoreAuthFromAppsScript(false);
  startWhatsApp();
});
