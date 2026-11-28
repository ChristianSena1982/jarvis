const express = require('express');
const cors = require('cors');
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

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['JARVIS Core', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      latestQr = qr;
      connectionStatus = 'QR_READY';
    }
    if (connection === 'open') {
      latestQr = '';
      connectionStatus = 'CONNECTED';
      connectedPhone = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : '';
    }
    if (connection === 'close') {
      connectionStatus = 'DISCONNECTED';
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        setTimeout(startWhatsApp, 2500);
      } else {
        connectionStatus = 'LOGGED_OUT';
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const remoteJid = msg.key.remoteJid || '';
      if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ''
      ).trim();
      if (!text) continue;

      const phone = remoteJid.replace(/@s\.whatsapp\.net$/, '');
      const contactName = (msg.pushName || '').trim();

      if (!APPS_SCRIPT_EXEC_URL) continue;

      try {
        const resp = await fetch(APPS_SCRIPT_EXEC_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({
            action: 'whatsapp_inbound',
            phone,
            contactName,
            message: text,
            source: 'baileys_bridge'
          })
        });
        const data = await resp.json();
        if (data && data.ok && data.autoReplyEnabled && data.reply && sock) {
          await sock.sendMessage(remoteJid, { text: String(data.reply) });
        }
      } catch (err) {
        console.error('Errore inoltro a Apps Script:', err.message);
      }
    }
  });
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

const path = require('path');

// ... dopo aver creato `const app = express();` e i tuoi middleware ...

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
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
