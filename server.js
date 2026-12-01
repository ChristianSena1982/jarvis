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
let reconnectTimer = null;
let backupTimer = null;
let qrCycleCount = 0;
const MAX_QR_CYCLES = 3;
const waLogs = [];
const recentMessageIds = new Set();

function rememberMessageId(id) {
  if (!id) return false;
  if (recentMessageIds.has(id)) return true;
  recentMessageIds.add(id);
  if (recentMessageIds.size > 1500) {
    const first = recentMessageIds.values().next().value;
    recentMessageIds.delete(first);
  }
  return false;
}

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

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delayMs);
}

async function forwardToAppsScript(payload) {
  if (!APPS_SCRIPT_EXEC_URL) {
    pushWaLog('ERROR', 'APPS_SCRIPT_EXEC_URL non impostato nelle variabili d’ambiente.');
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
      return JSON.parse(text);
    } catch (err) {
      pushWaLog('ERROR', `Tentativo ${attempt} verso Apps Script fallito: ${err.message}`);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  return null;
}

function extractPhoneFromJid(jid = '') {
  const cleanPart = String(jid).split('@')[0].split(':')[0];
  const digits = cleanPart.replace(/\D/g, '');
  return digits ? `+${digits}` : '';
}

async function saveConversationRecord({
  phone,
  remoteJid,
  contactName,
  direction,
  messageType,
  messageText,
  messageId = '',
  timestamp = ''
}) {
  if (!phone) return;
  await forwardToAppsScript({
    action: 'whatsapp_archive_message',
    phone,
    remoteJid: remoteJid || '',
    contactName: contactName || '',
    direction: direction || 'INBOUND',
    messageType: messageType || 'text',
    message: messageText || '',
    messageId: messageId || '',
    timestamp: timestamp || new Date().toISOString(),
    connectedAccount: connectedPhone ? `+${connectedPhone.replace(/\D/g, '')}` : '',
    source: 'baileys_bridge'
  });
}

async function restoreAuthFromAppsScript() {
  if (!APPS_SCRIPT_EXEC_URL) return;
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
  if (!APPS_SCRIPT_EXEC_URL || !fs.existsSync(AUTH_DIR)) return;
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
    pushWaLog('WARN', 'Trascrizione vocale WA non riuscita: ' + (tr && tr.error ? tr.error : 'risposta vuota'));
    return '';
  } catch (err) {
    pushWaLog('ERROR', 'Errore download/trascrizione vocale WA: ' + err.message);
    return '';
  }
}

async function startWhatsApp() {
  if (isStartingSocket) return;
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
    const { version } = await fetchLatestBaileysVersion();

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
      scheduleAuthBackup(2500);
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQr = qr;
        connectionStatus = 'QR_READY';
        pushWaLog('INFO', 'Nuovo QR code WhatsApp generato.');
      }

      if (connection === 'open') {
        latestQr = '';
        qrCycleCount = 0;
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
          connectionStatus = 'LOGGED_OUT';
          connectedPhone = '';
          latestQr = '';
          qrCycleCount = 0;
          pushWaLog('WARN', 'Sessione disconnessa dal telefono. Usa /reset-qr per rigenerare il QR code.');
          return;
        }

        if (statusCode === 408 || /qr refs attempts ended/i.test(reason)) {
          qrCycleCount += 1;
          latestQr = '';
          if (qrCycleCount >= MAX_QR_CYCLES) {
            connectionStatus = 'QR_EXPIRED';
            pushWaLog('WARN', 'QR scaduto dopo più tentativi. Richiedi /qr o /reset-qr per riprovare.');
            return;
          }
          connectionStatus = 'STARTING';
          scheduleReconnect(2500);
          return;
        }

        connectionStatus = 'DISCONNECTED';
        scheduleReconnect(4000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (!Array.isArray(messages)) return;
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const msgId = msg.key?.id || '';
          if (msgId && rememberMessageId(msgId)) continue;

          const remoteJid = msg.key?.remoteJid || '';
          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) continue;

          const participantJid = msg.key?.participant || '';
          const targetJid = remoteJid.endsWith('@g.us') && participantJid ? participantJid : remoteJid;
          const phone = extractPhoneFromJid(targetJid);
          if (!phone) continue;

          const isFromMe = Boolean(msg.key?.fromMe);
          const contactName = isFromMe ? '' : (msg.pushName || '').trim();
          const msgTimestamp = msg.messageTimestamp
            ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
            : new Date().toISOString();

          let text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            msg.message.documentMessage?.caption ||
            ''
          ).trim();

          let messageType = 'text';
          let isVoice = false;
          let isImage = false;
          let base64Image = '';
          let imageMimeType = '';

          if (msg.message.audioMessage) {
            isVoice = true;
            messageType = 'voice';
            if (!isFromMe) {
              pushWaLog('INFO', `Vocale WA ricevuto da ${phone}, avvio trascrizione...`, { phone });
              text = await transcribeAudioMessage(msg);
            } else if (!text) {
              text = '[Messaggio vocale inviato]';
            }
          }

          if (msg.message.imageMessage) {
            isImage = true;
            messageType = 'image';
            if (!isFromMe) {
              pushWaLog('INFO', `Foto WA ricevuta da ${phone}, avvio download...`, { phone });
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
            }
            if (!text) {
              text = isFromMe ? '[Foto inviata]' : 'L’utente ha inviato una foto senza testo aggiuntivo.';
            }
          }

          if (!text && !base64Image) {
            messageType = Object.keys(msg.message)[0] || 'media';
            text = `[Contenuto ${messageType}]`;
          }

          // Salva SEMPRE numero e messaggio (sia in entrata che in uscita) nello storico
          await saveConversationRecord({
            phone,
            remoteJid,
            contactName,
            direction: isFromMe ? 'OUTBOUND' : 'INBOUND',
            messageType,
            messageText: text,
            messageId: msgId,
            timestamp: msgTimestamp
          });

          // Se è un messaggio in uscita, non attivare auto-risposta AI
          if (isFromMe) {
            pushWaLog('OUTBOUND', `Archiviato messaggio inviato a ${phone}: "${text.slice(0, 120)}"`, { phone });
            continue;
          }

          pushWaLog(
            'INBOUND',
            `Da ${contactName || phone} (${phone}) [${isImage ? 'FOTO' : (isVoice ? 'VOCALE' : 'TESTO')}]: "${text}"`,
            { phone, contactName }
          );

          const data = await forwardToAppsScript({
            action: 'whatsapp_inbound',
            phone,
            contactName,
            message: text,
            isVoice,
            isImage,
            base64Image,
            imageMimeType,
            source: 'baileys_bridge'
          });

          if (data && data.ok && data.autoReplyEnabled && data.reply && sock) {
            const sentMsg = await sock.sendMessage(remoteJid, { text: String(data.reply) });
            pushWaLog('OUTBOUND', `Risposta inviata a ${phone}: "${String(data.reply)}"`, { phone });
            await saveConversationRecord({
              phone,
              remoteJid,
              contactName,
              direction: 'OUTBOUND',
              messageType: 'bot_reply',
              messageText: String(data.reply),
              messageId: sentMsg?.key?.id || '',
              timestamp: new Date().toISOString()
            });
          } else if (data && data.ok && !data.autoReplyEnabled) {
            pushWaLog('INFO', `Auto-risposta OFF: nessuna risposta inviata a ${phone}.`, { phone });
          }
        } catch (errMsg) {
          pushWaLog('ERROR', 'Errore gestione messaggio: ' + errMsg.message);
        }
      }
    });
  } catch (err) {
    pushWaLog('ERROR', 'Errore avvio WhatsApp: ' + err.message);
    scheduleReconnect(5000);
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
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/qr', async (req, res) => {
  if (!checkAuth(req, res)) return;

  if (connectionStatus !== 'CONNECTED' && !latestQr && !isStartingSocket) {
    qrCycleCount = 0;
    await startWhatsApp();
    for (let i = 0; i < 12; i++) {
      if (latestQr || connectionStatus === 'CONNECTED') break;
      await new Promise((r) => setTimeout(r, 500));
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
    connectionStatus = 'STARTING';
    await restoreAuthFromAppsScript();
    isStartingSocket = false;
    await startWhatsApp();
    return res.json({
      ok: true,
      connected: connectionStatus === 'CONNECTED',
      status: connectionStatus,
      phone: connectedPhone
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/reset-qr', async (req, res) => {
  if (!checkAuth(req, res)) return;
  try {
    clearReconnectTimer();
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
    connectionStatus = 'STARTING';

    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    await forwardToAppsScript({ action: 'whatsapp_session', subAction: 'save', resetFirst: true, files: {} });

    isStartingSocket = false;
    await startWhatsApp();

    for (let i = 0; i < 12; i++) {
      if (latestQr || connectionStatus === 'CONNECTED') break;
      await new Promise((r) => setTimeout(r, 500));
    }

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
    const jid = rawPhone + '@s.whatsapp.net';
    const sent = await sock.sendMessage(jid, { text });
    pushWaLog('OUTBOUND', `Invio manuale a ${rawPhone}: "${text.slice(0, 140)}"`, { phone: rawPhone });
    await saveConversationRecord({
      phone: `+${rawPhone}`,
      remoteJid: jid,
      contactName: '',
      direction: 'OUTBOUND',
      messageType: 'manual_send',
      messageText: text,
      messageId: sent?.key?.id || '',
      timestamp: new Date().toISOString()
    });
    return res.json({ ok: true, phone: rawPhone });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, async () => {
  pushWaLog('INFO', 'JARVIS WhatsApp Bridge attivo sulla porta ' + PORT);
  await restoreAuthFromAppsScript();
  startWhatsApp();
});
