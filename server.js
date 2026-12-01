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
const BASE_AUTH_ROOT = __dirname;
const MAX_QR_CYCLES = 3;

// Mappa delle sessioni per utente: userId -> sessionState
const sessions = new Map();

function sanitizeUserId(rawId) {
  const clean = String(rawId || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
  return clean || 'default';
}

function getSession(rawUserId) {
  const userId = sanitizeUserId(rawUserId);
  if (!sessions.has(userId)) {
    sessions.set(userId, {
      userId,
      authDir: path.join(BASE_AUTH_ROOT, userId === 'default' ? 'auth_info_baileys' : `auth_info_baileys_${userId}`), sock: null, latestQr: '', connectionStatus: 'STARTING', connectedPhone: '', isStartingSocket: false, reconnectTimer: null, backupTimer: null, qrCycleCount: 0, waLogs: [] }); } return sessions.get(userId); }  function pushWaLog(sess, level, message, meta = {}) { const entry = { timestamp: new Date().toISOString(), level: String(level \vert{}\vert{} 'INFO').toUpperCase(), message: String(message \vert{}\vert{} '').trim(), userId: sess.userId, ...meta }; sess.waLogs.push(entry); if (sess.waLogs.length > 80) { sess.waLogs.shift(); } console.log(`[WA:${sess.userId}:${entry.level}]${entry.message}`);
}

function clearReconnectTimer(sess) {
  if (sess.reconnectTimer) {
    clearTimeout(sess.reconnectTimer);
    sess.reconnectTimer = null;
  }
}

function scheduleReconnect(sess, delayMs = 4000) {
  if (sess.reconnectTimer) return;
  sess.reconnectTimer = setTimeout(() => {
    sess.reconnectTimer = null;
    startWhatsApp(sess.userId);
  }, delayMs);
}

async function forwardToAppsScript(payload, userId = 'default') {
  if (!APPS_SCRIPT_EXEC_URL) {
    console.warn('[WA] APPS_SCRIPT_EXEC_URL non impostato.');
    return null;
  }

  const bodyWithAuth = {
    ...payload,
    userId: sanitizeUserId(payload.userId || userId),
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
      return JSON.parse(text);
    } catch (err) {
      console.error(`[WA] Tentativo ${attempt} verso Apps Script fallito:${err.message}`);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  return null;
}

async function restoreAuthFromAppsScript(sess) {
  if (!APPS_SCRIPT_EXEC_URL) return;
  try {
    const json = await forwardToAppsScript({
      action: 'whatsapp_session',
      subAction: 'load',
      userId: sess.userId
    }, sess.userId);

    if (json && json.ok && json.files && Object.keys(json.files).length > 0) {
      fs.mkdirSync(sess.authDir, { recursive: true });
      for (const [name, content] of Object.entries(json.files)) {
        const safeName = path.basename(name);
        fs.writeFileSync(path.join(sess.authDir, safeName), Buffer.from(String(content), 'base64'));
      }
      pushWaLog(sess, 'INFO', `Sessione ripristinata (${Object.keys(json.files).length} file).`);
    }
  } catch (err) {
    pushWaLog(sess, 'ERROR', 'Errore ripristino sessione: ' + err.message);
  }
}

function collectAuthFilesBase64(sess) {
  if (!fs.existsSync(sess.authDir)) return {};
  const files = {};
  const names = fs.readdirSync(sess.authDir).sort();
  for (const name of names) {
    const full = path.join(sess.authDir, name);
    if (fs.statSync(full).isFile()) {
      files[name] = fs.readFileSync(full).toString('base64');
    }
  }
  return files;
}

async function backupAuthToAppsScript(sess) {
  if (!APPS_SCRIPT_EXEC_URL || !fs.existsSync(sess.authDir)) return;
  try {
    const files = collectAuthFilesBase64(sess);
    const entries = Object.entries(files);
    if (entries.length === 0) return;

    const batchSize = 15;
    for (let i = 0; i < entries.length; i += batchSize) {
      const chunk = Object.fromEntries(entries.slice(i, i + batchSize));
      await forwardToAppsScript({
        action: 'whatsapp_session',
        subAction: 'save',
        userId: sess.userId,
        resetFirst: i === 0,
        files: chunk
      }, sess.userId);
    }
    pushWaLog(sess, 'INFO', `Sessione salvata su Apps Script (${entries.length} file).`);
  } catch (err) {
    pushWaLog(sess, 'ERROR', 'Errore backup sessione: ' + err.message);
  }
}

function scheduleAuthBackup(sess, delayMs = 2500) {
  if (sess.backupTimer) clearTimeout(sess.backupTimer);
  sess.backupTimer = setTimeout(() => {
    sess.backupTimer = null;
    backupAuthToAppsScript(sess);
  }, delayMs);
}

async function transcribeAudioMessage(sess, msg) {
  const audioMsg = msg.message?.audioMessage;
  if (!audioMsg) return '';

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sess.sock.updateMediaMessage
      }
    );
    if (!buffer || buffer.length === 0) return '';

    const base64Audio = Buffer.from(buffer).toString('base64');
    const mimeType = (audioMsg.mimetype || 'audio/ogg; codecs=opus').split(';')[0].trim();

    const tr = await forwardToAppsScript({
      action: 'transcribe',
      base64Audio,
      mimeType,
      source: 'whatsapp_voice',
      userId: sess.userId
    }, sess.userId);

    if (tr && tr.ok && tr.text) {
      return String(tr.text).trim();
    }
    pushWaLog(sess, 'WARN', 'Trascrizione vocale WA non riuscita: ' + (tr && tr.error ? tr.error : 'risposta vuota'));
    return '';
  } catch (err) {
    pushWaLog(sess, 'ERROR', 'Errore download/trascrizione vocale WA: ' + err.message);
    return '';
  }
}

async function recordWhatsAppMessage(sess, { phone, contactName, direction, msgType, text, timestamp }) {
  if (!phone) return;
  await forwardToAppsScript({
    action: 'whatsapp_log_message',
    userId: sess.userId,
    accountPhone: sess.connectedPhone || '',
    phone: String(phone).replace(/\D/g, ''),
    contactName: String(contactName || '').trim(),
    direction: direction === 'OUT' ? 'OUT' : 'IN',
    msgType: msgType || 'TEXT',
    text: String(text || '').trim(),
    timestamp: timestamp || new Date().toISOString()
  }, sess.userId);
}

async function startWhatsApp(rawUserId = 'default') {
  const sess = getSession(rawUserId);
  if (sess.isStartingSocket) return;
  sess.isStartingSocket = true;
  clearReconnectTimer(sess);

  try {
    if (sess.sock) {
      try {
        sess.sock.ev.removeAllListeners();
        sess.sock.end(undefined);
      } catch (e) {}
      sess.sock = null;
    }

    fs.mkdirSync(sess.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(sess.authDir);
    const { version } = await fetchLatestBaileysVersion();

    sess.sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['JARVIS Core', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sess.sock.ev.on('creds.update', async () => {
      await saveCreds();
      scheduleAuthBackup(sess, 2500);
    });

    sess.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sess.latestQr = qr;
        sess.connectionStatus = 'QR_READY';
        pushWaLog(sess, 'INFO', 'Nuovo QR code WhatsApp generato.');
      }

      if (connection === 'open') {
        sess.latestQr = '';
        sess.qrCycleCount = 0;
        sess.connectionStatus = 'CONNECTED';
        sess.connectedPhone = (sess.sock.user && sess.sock.user.id) ? sess.sock.user.id.split(':')[0] : '';
        pushWaLog(sess, 'INFO', 'WhatsApp connesso: ' + (sess.connectedPhone || 'numero attivo'));
        scheduleAuthBackup(sess, 1500);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || 'chiusura socket';
        pushWaLog(sess, 'WARN', 'Connessione WhatsApp chiusa. Codice: ' + (statusCode || 'sconosciuto') + ' | Motivo: ' + reason);

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          sess.connectionStatus = 'LOGGED_OUT';
          sess.connectedPhone = '';
          sess.latestQr = '';
          sess.qrCycleCount = 0;
          pushWaLog(sess, 'WARN', 'Sessione disconnessa dal telefono. Usa /reset-qr per rigenerare il QR code.');
          return;
        }

        if (statusCode === 408 || /qr refs attempts ended/i.test(reason)) {
          sess.qrCycleCount += 1;
          sess.latestQr = '';
          if (sess.qrCycleCount >= MAX_QR_CYCLES) {
            sess.connectionStatus = 'QR_EXPIRED';
            pushWaLog(sess, 'WARN', 'QR scaduto dopo più tentativi. Richiedi /qr o /reset-qr per riprovare.');
            return;
          }
          sess.connectionStatus = 'STARTING';
          scheduleReconnect(sess, 2500);
          return;
        }

        sess.connectionStatus = 'DISCONNECTED';
        scheduleReconnect(sess, 4000);
      }
    });

    sess.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const remoteJid = msg.key.remoteJid || '';
          if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

          const phone = remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
          const contactName = (msg.pushName || '').trim();
          const msgTs = msg.messageTimestamp
            ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
            : new Date().toISOString();

          let text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            ''
          ).trim();

          let msgType = 'TEXT';
          let isVoice = false;
          if (!text && msg.message.audioMessage) {
            isVoice = true;
            msgType = 'AUDIO';
            if (!msg.key.fromMe) {
              pushWaLog(sess, 'INFO', `Vocale WA ricevuto da ${phone}, avvio trascrizione...`, { phone });
              text = await transcribeAudioMessage(sess, msg);
            } else {
              text = '[Nota vocale inviata]';
            }
          }

          let base64Image = '';
          let imageMimeType = '';
          let isImage = false;
          if (msg.message.imageMessage) {
            isImage = true;
            msgType = 'IMAGE';
            if (!msg.key.fromMe) {
              pushWaLog(sess, 'INFO', `Foto WA ricevuta da ${phone}, avvio download...`, { phone });
              try {
                const imgBuffer = await downloadMediaMessage(
                  msg,
                  'buffer',
                  {},
                  {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sess.sock.updateMediaMessage
                  }
                );
                if (imgBuffer && imgBuffer.length > 0) {
                  base64Image = Buffer.from(imgBuffer).toString('base64');
                  imageMimeType = (msg.message.imageMessage.mimetype || 'image/jpeg').split(';')[0].trim();
                }
              } catch (errImg) {
                pushWaLog(sess, 'ERROR', 'Errore download foto WA: ' + errImg.message);
              }
              if (!text) {
                text = 'L’utente ha inviato una foto senza testo aggiuntivo.';
              }
            } else if (!text) {
              text = '[Immagine inviata]';
            }
          }

          if (!text && !base64Image) continue;

          // Se il messaggio è inviato da noi (fromMe), lo salviamo nello storico ma non auto-rispondiamo
          if (msg.key.fromMe) {
            await recordWhatsAppMessage(sess, {
              phone,
              contactName,
              direction: 'OUT',
              msgType,
              text,
              timestamp: msgTs
            });
            continue;
          }

          pushWaLog(
            sess,
            'INBOUND',
            `Da ${contactName \vert{}\vert{} phone} (${phone}) [${msgType}]: "${text}"`,
            { phone, contactName }
          );

          await recordWhatsAppMessage(sess, {
            phone,
            contactName,
            direction: 'IN',
            msgType,
            text,
            timestamp: msgTs
          });

          const data = await forwardToAppsScript({
            action: 'whatsapp_inbound',
            userId: sess.userId,
            phone,
            contactName,
            message: text,
            isVoice,
            isImage,
            base64Image,
            imageMimeType,
            source: 'baileys_bridge'
          }, sess.userId);

          if (data && data.ok && data.autoReplyEnabled && data.reply && sess.sock) {
            const replyStr = String(data.reply);
            await sess.sock.sendMessage(remoteJid, { text: replyStr });
            pushWaLog(sess, 'OUTBOUND', `Risposta inviata a ${phone}: "${replyStr}"`, { phone });
            await recordWhatsAppMessage(sess, {
              phone,
              contactName,
              direction: 'OUT',
              msgType: 'AUTO_REPLY',
              text: replyStr,
              timestamp: new Date().toISOString()
            });
          } else if (data && data.ok && !data.autoReplyEnabled) {
            pushWaLog(sess, 'INFO', `Auto-risposta OFF: nessuna risposta inviata a ${phone}.`, { phone });
          }
        } catch (errMsg) {
          pushWaLog(sess, 'ERROR', 'Errore gestione messaggio: ' + errMsg.message);
        }
      }
    });
  } catch (err) {
    pushWaLog(sess, 'ERROR', 'Errore avvio WhatsApp: ' + err.message);
    scheduleReconnect(sess, 5000);
  } finally {
    sess.isStartingSocket = false;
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
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/qr', async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession(req.query.userId || req.headers['x-user-id'] || 'default');

  if (sess.connectionStatus !== 'CONNECTED' && !sess.latestQr && !sess.isStartingSocket) {
    sess.qrCycleCount = 0;
    await startWhatsApp(sess.userId);
    for (let i = 0; i < 12; i++) {
      if (sess.latestQr || sess.connectionStatus === 'CONNECTED') break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  res.json({
    ok: true,
    userId: sess.userId,
    connected: sess.connectionStatus === 'CONNECTED',
    status: sess.connectionStatus,
    phone: sess.connectedPhone,
    qr: sess.latestQr || ''
  });
});

app.get('/logs', (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession(req.query.userId || req.headers['x-user-id'] || 'default');
  const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 80);
  res.json({
    ok: true,
    userId: sess.userId,
    connected: sess.connectionStatus === 'CONNECTED',
    status: sess.connectionStatus,
    phone: sess.connectedPhone,
    logs: sess.waLogs.slice(-limit)
  });
});

app.post('/reconnect', async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession((req.body && req.body.userId) || req.query.userId || 'default');
  try {
    sess.qrCycleCount = 0;
    sess.connectionStatus = 'STARTING';
    await restoreAuthFromAppsScript(sess);
    sess.isStartingSocket = false;
    await startWhatsApp(sess.userId);
    return res.json({
      ok: true,
      userId: sess.userId,
      connected: sess.connectionStatus === 'CONNECTED',
      status: sess.connectionStatus,
      phone: sess.connectedPhone
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/reset-qr', async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession((req.body && req.body.userId) || req.query.userId || 'default');
  try {
    clearReconnectTimer(sess);
    if (sess.sock) {
      try {
        sess.sock.ev.removeAllListeners();
        sess.sock.end(undefined);
      } catch (e) {}
      sess.sock = null;
    }

    sess.latestQr = '';
    sess.connectedPhone = '';
    sess.qrCycleCount = 0;
    sess.connectionStatus = 'STARTING';

    if (fs.existsSync(sess.authDir)) {
      fs.rmSync(sess.authDir, { recursive: true, force: true });
    }
    await forwardToAppsScript({
      action: 'whatsapp_session',
      subAction: 'save',
      userId: sess.userId,
      resetFirst: true,
      files: {}
    }, sess.userId);

    sess.isStartingSocket = false;
    await startWhatsApp(sess.userId);

    for (let i = 0; i < 12; i++) {
      if (sess.latestQr || sess.connectionStatus === 'CONNECTED') break;
      await new Promise((r) => setTimeout(r, 500));
    }

    return res.json({
      ok: true,
      userId: sess.userId,
      connected: sess.connectionStatus === 'CONNECTED',
      status: sess.connectionStatus,
      phone: sess.connectedPhone,
      qr: sess.latestQr || ''
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/status', (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession(req.query.userId || req.headers['x-user-id'] || 'default');
  res.json({
    ok: true,
    userId: sess.userId,
    connected: sess.connectionStatus === 'CONNECTED',
    status: sess.connectionStatus,
    phone: sess.connectedPhone,
    hasQr: Boolean(sess.latestQr)
  });
});

app.post('/send', async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sess = getSession((req.body && req.body.userId) || req.query.userId || 'default');
  try {
    if (!sess.sock || sess.connectionStatus !== 'CONNECTED') {
      return res.status(409).json({ ok: false, error: 'WhatsApp non connesso per questo utente' });
    }
    const rawPhone = String(req.body.phone || '').replace(/\D/g, '');
    const text = String(req.body.reply || req.body.message || '').trim();
    if (!rawPhone || !text) {
      return res.status(400).json({ ok: false, error: 'phone e message/reply sono obbligatori' });
    }
    await sess.sock.sendMessage(rawPhone + '@s.whatsapp.net', { text });
    pushWaLog(sess, 'OUTBOUND', `Invio manuale a ${rawPhone}: "${text.slice(0, 140)}"`, { phone: rawPhone });
    await recordWhatsAppMessage(sess, {
      phone: rawPhone,
      contactName: '',
      direction: 'OUT',
      msgType: 'MANUAL',
      text,
      timestamp: new Date().toISOString()
    });
    return res.json({ ok: true, userId: sess.userId, phone: rawPhone });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, async () => {
  const defaultSess = getSession('default');
  pushWaLog(defaultSess, 'INFO', 'JARVIS WhatsApp Bridge Multi-Utente attivo sulla porta ' + PORT);
  await restoreAuthFromAppsScript(defaultSess);
  startWhatsApp('default');
});
