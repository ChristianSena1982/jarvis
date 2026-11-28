const express = require('express');
const cors = require('cors');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const PORT = process.env.PORT || 3000;
const APPS_SCRIPT_EXEC_URL = (process.env.APPS_SCRIPT_EXEC_URL || '').trim();
const BRIDGE_TOKEN = (process.env.BRIDGE_TOKEN || '').trim();

let sock = null;
let latestQr = '';
let connectionStatus = 'STARTING';
let connectedPhone = '';
let isStartingSocket = false;
let reconnectTimer = null;

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delayMs);
}

async function forwardToAppsScript(payload) {
  if (!APPS_SCRIPT_EXEC_URL) {
    console.error('APPS_SCRIPT_EXEC_URL non impostato nelle variabili d’ambiente.');
    return null;
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(APPS_SCRIPT_EXEC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow'
      });
      const text = await resp.text();
      return JSON.parse(text);
    } catch (err) {
      console.error(`Tentativo ${attempt} verso Apps Script fallito:`, err.message);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  return null;
}

async function startWhatsApp() {
  if (isStartingSocket) return;
  isStartingSocket = true;

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch (e) {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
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

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQr = qr;
        connectionStatus = 'QR_READY';
        console.log('Nuovo QR code WhatsApp generato.');
      }

      if (connection === 'open') {
        latestQr = '';
        connectionStatus = 'CONNECTED';
        connectedPhone = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : '';
        console.log('WhatsApp connesso:', connectedPhone || 'numero attivo');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || 'chiusura socket';
        console.log('Connessione WhatsApp chiusa. Codice:', statusCode || 'sconosciuto', '| Motivo:', reason);

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          connectionStatus = 'LOGGED_OUT';
          connectedPhone = '';
          latestQr = '';
          console.log('Sessione disconnessa dal telefono. Rigenera il QR code.');
          return;
        }

        connectionStatus = 'DISCONNECTED';
        scheduleReconnect(4000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;
          const remoteJid = msg.key.remoteJid || '';
          if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

          const text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            ''
          ).trim();
          if (!text) continue;

          const phone = remoteJid.replace(/@s\.whatsapp\.net$/, '');
          const contactName = (msg.pushName || '').trim();
          console.log(`Messaggio WA ricevuto da ${phone}: "${text}"`);

          const data = await forwardToAppsScript({
            action: 'whatsapp_inbound',
            phone,
            contactName,
            message: text,
            source: 'baileys_bridge'
          });

          console.log('Risposta Apps Script:', JSON.stringify(data));

          if (data && data.ok && data.autoReplyEnabled && data.reply && sock) {
            await sock.sendMessage(remoteJid, { text: String(data.reply) });
            console.log(`Risposta inviata a ${phone}.`);
          }
        } catch (errMsg) {
          console.error('Errore gestione messaggio in ingresso:', errMsg.message);
        }
      }
    });
  } catch (err) {
    console.error('Errore avvio WhatsApp:', err.message);
    scheduleReconnect(5000);
  } finally {
    isStartingSocket = false;
  }
}

const fs = require('fs');
const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

async function restoreAuthFromAppsScript() {
  if (!APPS_SCRIPT_EXEC_URL) return;
  try {
    const resp = await fetch(APPS_SCRIPT_EXEC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'whatsapp_session', subAction: 'load' }),
      redirect: 'follow'
    });
    const json = JSON.parse(await resp.text());
    if (json && json.ok && json.files && Object.keys(json.files).length > 0) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      for (const [name, content] of Object.entries(json.files)) {
        fs.writeFileSync(path.join(AUTH_DIR, name), Buffer.from(content, 'base64'));
      }
      console.log('Sessione WhatsApp ripristinata da Apps Script.');
    }
  } catch (err) {
    console.error('Errore ripristino sessione:', err.message);
  }
}

async function backupAuthToAppsScript() {
  if (!APPS_SCRIPT_EXEC_URL || !fs.existsSync(AUTH_DIR)) return;
  try {
    const files = {};
    for (const name of fs.readdirSync(AUTH_DIR)) {
      const full = path.join(AUTH_DIR, name);
      if (fs.statSync(full).isFile()) {
        files[name] = fs.readFileSync(full).toString('base64');
      }
    }
    await fetch(APPS_SCRIPT_EXEC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'whatsapp_session', subAction: 'save', files }),
      redirect: 'follow'
    });
    console.log('Sessione WhatsApp salvata su Apps Script.');
  } catch (err) {
    console.error('Errore backup sessione:', err.message);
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

app.get('/qr', (req, res) => {
  if (!checkAuth(req, res)) return;
  res.json({
    ok: true,
    connected: connectionStatus === 'CONNECTED',
    status: connectionStatus,
    phone: connectedPhone,
    qr: latestQr || ''
  });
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
    await sock.sendMessage(rawPhone + '@s.whatsapp.net', { text });
    return res.json({ ok: true, phone: rawPhone });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log('JARVIS WhatsApp Bridge attivo sulla porta ' + PORT);
  startWhatsApp();
});
