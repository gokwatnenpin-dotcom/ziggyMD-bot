'use strict';

/*
 * wa-md-selfbot — single-file WhatsApp Multi-Device self-bot.
 *
 * Pair YOUR OWN number from Telegram, then control it from WhatsApp.
 *
 * Env vars:
 *   TELEGRAM_BOT_TOKEN      required for /pair (create via @BotFather)
 *   TELEGRAM_ALLOWED_CHAT   optional: restrict Telegram control to one chat id
 *   AUTH_DIR                session location (default ./auth).
 *                            On Railway mount a volume here so the session
 *                            survives restarts, e.g. AUTH_DIR=/data
 *
 * Deploy: Railway, Node >= 18, command `npm start`. That's it.
 */

const fs = require('fs');
const path = require('path');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  delay,
  jidNormalizedUser,
  Browsers,
} = require('@whiskeysockets/baileys');
const pino = require('pino');

// minimal .env loader (no dependency) — Railway env vars still win
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { /* ignore */ }

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED_TG = process.env.TELEGRAM_ALLOWED_CHAT || '';
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');

let sock = null;
let ownJid = null;
let autoReply = null;
let readReceipts = true;
let msgCount = 0;
let tgOffset = 0;
let lastKeys = {};  // chat -> last incoming message key
const startTime = Date.now();

const WS_OPEN = 1;

const MENU = [
  '*MD Self-Bot — commands*',
  '',
  '.menu — show this menu',
  '.ping — quick check',
  '.alive — uptime + connection state',
  '.status — full session info',
  '.reply <text|off> — auto-reply to DMs',
  '.read — mark all chats read',
  '.unread — mark all chats unread',
  '.spam <1-20> <text> — self stress-test (your own chat only)',
  '.dl <url> — download and send a file',
  '.join <invite-link> — join a group',
  '.leave — leave this group',
].join('\n');

const TG_HELP = [
  '*MD Self-Bot — Telegram remote*',
  '',
  '/pair <phone> — get a WhatsApp pairing code for your own number',
  '/status — bot status',
  '/logout — wipe the session and re-pair',
  '/help — this message',
  '',
  'Example: /pair 234123456666',
].join('\n');

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'application/json': '.json',
};

function uptime() {
  const s = Math.floor((Date.now() - startTime) / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d + 'd ' + h + 'h ' + m + 'm ' + (s % 60) + 's';
}

function getText(m) {
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage && m.extendedTextMessage.text) return m.extendedTextMessage.text;
  if (m.imageMessage && m.imageMessage.caption) return m.imageMessage.caption;
  if (m.videoMessage && m.videoMessage.caption) return m.videoMessage.caption;
  return '';
}

function extFromMime(ct) {
  return MIME_EXT[ct] || '.bin';
}

/* ------------------------- WhatsApp (Baileys) ------------------------- */

async function makeSocket() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const s = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    browser: Browsers.ubuntu('Chrome'),
  });
  sock = s;
  s.ev.on('creds.update', saveCreds);
  s.ev.on('connection.update', onConnectionUpdate);
  s.ev.on('messages.upsert', onMessagesUpsert);
  return s;
}

function onConnectionUpdate(update) {
  const { connection, lastDisconnect, qr } = update;
  if (qr) console.log('[wa] QR emitted (prefer /pair in Telegram)');
  if (connection === 'open') {
    ownJid = jidNormalizedUser(sock.user.id);
    console.log('[wa] connected as', ownJid);
  } else if (connection === 'close') {
    const status = lastDisconnect && lastDisconnect.error ? lastDisconnect.error.output.statusCode : null;
    const loggedOut = status === DisconnectReason.loggedOut;
    console.log('[wa] closed (status ' + status + ')' + (loggedOut ? ' — logged out' : ' — reconnecting…'));
    if (!loggedOut) setTimeout(makeSocket, 4000);
  }
}

async function onMessagesUpsert({ messages }) {
  for (const msg of messages) {
    if (!msg.message || !msg.key) continue;
    const chat = msg.key.remoteJid;
    if (!chat || chat === 'status@broadcast') continue;
    msgCount++;
    const text = getText(msg.message);

    if (msg.key.fromMe) {
      await handleCommand(text, msg);
    } else if (autoReply && !chat.endsWith('@g.us')) {
      try {
        await sock.sendMessage(chat, { text: autoReply }, { quoted: msg });
      } catch (e) {
        console.error('[wa] auto-reply failed:', e.message);
      }
    }

    if (!msg.key.fromMe) lastKeys[chat] = msg.key;

    if (readReceipts && !msg.key.fromMe) {
      try {
        await sock.readMessages([msg.key]);
      } catch (e) { /* non-fatal */ }
    }
  }
}

async function handleCommand(text, msg) {
  if (!text || text.charAt(0) !== '.') return;
  const chat = msg.key.remoteJid;
  const parts = text.slice(1).trim().split(/\s+/);
  const cmd = (parts.shift() || '').toLowerCase();
  const arg = parts.join(' ');
  const reply = (t) => sock.sendMessage(chat, { text: t }, { quoted: msg });

  switch (cmd) {
    case 'menu':
      return reply(MENU);
    case 'ping':
      return reply('Pong! running for ' + uptime());
    case 'alive':
      return reply(
        '*Alive*\n' +
        'Uptime: ' + uptime() + '\n' +
        'WhatsApp: ' + (sock.ws && sock.ws.readyState === WS_OPEN ? 'connected' : 'connecting')
      );
    case 'status':
      return reply(
        '*Status*\n' +
        '• WhatsApp: ' + (sock.ws && sock.ws.readyState === WS_OPEN ? 'connected' : 'connecting') + '\n' +
        '• Paired as: ' + (ownJid || 'not paired yet') + '\n' +
        '• Registered: ' + sock.authState.creds.registered + '\n' +
        '• Uptime: ' + uptime() + '\n' +
        '• Messages seen: ' + msgCount + '\n' +
        '• Chats loaded: ' + Object.keys(sock.chats || {}).length + '\n' +
        '• Auto-reply: ' + (autoReply ? '"' + autoReply + '"' : 'off') + '\n' +
        '• Read receipts: ' + (readReceipts ? 'on' : 'off')
      );
    case 'reply': {
      if (!arg) return reply('Usage: .reply <text> | .reply off');
      if (arg.toLowerCase() === 'off') {
        autoReply = null;
        return reply('Auto-reply disabled.');
      }
      autoReply = arg;
      return reply('Auto-reply set: "' + arg + '"');
    }
    case 'read':
    case 'unread': {
      const type = cmd === 'read' ? 'read' : 'unread';
      readReceipts = cmd === 'read';
      let done = 0;
      for (const jid of Object.keys(lastKeys)) {
        try {
          if (type === 'read') await sock.readMessages([lastKeys[jid]]);
          else await sock.sendReceipts([lastKeys[jid]], 'unread');
          done++;
        } catch (e) { /* skip */ }
      }
      return reply('Marked ' + done + ' chats as ' + type + '. Auto-receipts: ' + (readReceipts ? 'on' : 'off'));
    }
    case 'spam': {
      const n = parseInt(parts[0], 10);
      const txt = parts.slice(1).join(' ');
      if (!n || n < 1 || n > 20) return reply('Usage: .spam <1-20> <text>');
      if (!txt) return reply('Give me some text to send.');
      if (chat !== ownJid) return reply('Only works in your own chat (message yourself).');
      for (let i = 0; i < n; i++) {
        await sock.sendMessage(ownJid, { text: txt });
        await delay(700);
      }
      return reply('Sent ' + n + ' messages to yourself.');
    }
    case 'dl': {
      if (!/^https?:\/\//i.test(arg)) return reply('Usage: .dl <direct media url>');
      try {
        const res = await fetch(arg, { redirect: 'follow' });
        if (!res.ok) return reply('HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 60 * 1024 * 1024) return reply('File too big (max 60 MB).');
        const ct = res.headers.get('content-type') || 'application/octet-stream';
        let fn = path.basename(new URL(arg).pathname) || 'file';
        if (!fn.includes('.')) fn += extFromMime(ct);
        await sock.sendMessage(chat, { document: buf, mimetype: ct, fileName: fn }, { quoted: msg });
        return reply('Sent "' + fn + '" (' + (buf.length / 1024 / 1024).toFixed(2) + ' MB).');
      } catch (e) {
        return reply('Download failed: ' + e.message);
      }
    }
    case 'join': {
      const m = arg.match(/invite\/([A-Za-z0-9_-]+)/);
      if (!m) return reply('Usage: .join https://chat.whatsapp.com/invite/CODE');
      try {
        const gid = await sock.groupAcceptInvite(m[1]);
        return reply('Joined group ' + gid);
      } catch (e) {
        return reply('Join failed: ' + e.message);
      }
    }
    case 'leave': {
      if (!chat.endsWith('@g.us')) return reply('Use this inside a group.');
      await sock.groupLeave(chat);
      return; // we left, nothing to send back
    }
    default:
      return reply('Unknown command. Use .menu');
  }
}

/* ---------------------------- Telegram side ---------------------------- */

async function tgSend(chatId, text) {
  if (!TOKEN) return;
  try {
    await fetch('https://api.telegram.org/bot' + TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' }),
    });
  } catch (e) {
    console.error('[tg] send failed:', e.message);
  }
}

async function pairNow(phone) {
  if (sock && sock.authState.creds.registered) {
    return 'Already paired as ' + (ownJid || 'your number') + '. Use /logout to re-pair.';
  }
  if (!sock) await makeSocket();
  for (let i = 0; i < 15; i++) {
    try {
      const code = await sock.requestPairingCode(phone);
      return '*Pairing code* for +' + phone + ':\n\n`' + code + '`\n\nOpen WhatsApp → Linked Devices → Link a device → *Link with phone number instead* → enter the code (dashes are optional). Valid ~1 minute.';
    } catch (e) {
      await delay(2000);
    }
  }
  return 'Could not obtain a pairing code. Make sure the number has WhatsApp and try again.';
}

async function tgLogout() {
  try {
    if (sock) sock.end(new Error('logout requested via Telegram'));
  } catch (e) { /* ignore */ }
  await delay(1500);
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  ownJid = null;
  sock = null;
  await makeSocket();
  return 'Session wiped. Send /pair <phone> to pair a new number.';
}

function tgStatus() {
  return (
    '*Bot status*\n' +
    '• WhatsApp: ' + (sock && sock.ws && sock.ws.readyState === WS_OPEN ? 'connected' : 'connecting') + '\n' +
    '• Paired as: ' + (ownJid || '—') + '\n' +
    '• Registered: ' + (sock && sock.authState.creds.registered ? 'yes' : 'no') + '\n' +
    '• Uptime: ' + uptime() + '\n' +
    '• Messages seen: ' + msgCount + '\n' +
    '• Telegram: ok'
  );
}

async function tgHandle(m) {
  const chatId = String(m.chat.id);
  if (ALLOWED_TG && chatId !== String(ALLOWED_TG)) return;
  const text = (m.text || '').trim();
  if (!text.startsWith('/')) return;
  const [cmd, ...args] = text.split(/\s+/);
  switch (cmd.toLowerCase()) {
    case '/start':
    case '/help':
      return tgSend(chatId, TG_HELP);
    case '/pair': {
      const phone = (args[0] || '').replace(/[^\d]/g, '');
      if (!/^\d{8,15}$/.test(phone)) {
        return tgSend(chatId, 'Usage: /pair <phone with country code>\nExample: /pair 234123456666');
      }
      await tgSend(chatId, 'Requesting pairing code…');
      return tgSend(chatId, await pairNow(phone));
    }
    case '/status':
      return tgSend(chatId, tgStatus());
    case '/logout':
      return tgSend(chatId, await tgLogout());
    default:
      return tgSend(chatId, 'Unknown command. Use /help');
  }
}

async function tgPoll() {
  if (!TOKEN) {
    console.log('[tg] TELEGRAM_BOT_TOKEN not set — Telegram pairing disabled (QR fallback only).');
    return;
  } else {
    console.log('[tg] Telegram pairing enabled');
  }
  while (true) {
    try {
      const res = await fetch(
        'https://api.telegram.org/bot' + TOKEN + '/getUpdates?timeout=25&offset=' + tgOffset,
        { signal: AbortSignal.timeout(60000) }
      );
      const data = await res.json();
      if (data.ok && Array.isArray(data.result)) {
        for (const u of data.result) {
          tgOffset = u.update_id + 1;
          if (u.message && u.message.text) tgHandle(u.message);
        }
      }
    } catch (e) {
      console.error('[tg] poll error:', e.message);
      await delay(2000);
    }
    await delay(300);
  }
}

/* --------------------------------- main --------------------------------- */

fs.mkdirSync(AUTH_DIR, { recursive: true });

(async () => {
  console.log('[bot] starting…  auth:', AUTH_DIR);
  await makeSocket();
  tgPoll();
})();
