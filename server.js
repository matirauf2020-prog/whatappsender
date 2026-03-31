/**
 * WHATSAPP WEB CAMPAIGN SERVER
 * Muhammad Muti-ur-Rauf | PV Designer Outreach Tool
 * 
 * HOW TO RUN:
 *   1. npm install           (downloads Puppeteer + Chrome)
 *   2. node server.js
 *   3. Open http://localhost:3002 in your browser
 *   4. Scan the QR code shown in the browser using WhatsApp on your phone
 *   5. Upload your CSV and start the campaign
 *
 * NOTE: First run takes 2-3 minutes to download Chrome (~150MB)
 */

const express  = require('express');
const multer   = require('multer');
const puppeteer = require('puppeteer');
const { parse } = require('csv-parse/sync');
const path     = require('path');
const fs       = require('fs');

const app  = express();
const PORT = 3002;

app.use(express.json());
app.use(express.static(__dirname));

const upload = multer({ storage: multer.memoryStorage() });

let browser = null;
let page    = null;
let isReady = false; // WhatsApp Web fully loaded

// ─────────────────────────────────────────────
// ROUTE: UI
// ─────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ─────────────────────────────────────────────
// ROUTE: Launch WhatsApp Web & get QR
// ─────────────────────────────────────────────
app.post('/launch', async (req, res) => {
  try {
    if (browser) {
      try { await browser.close(); } catch(e) {}
      browser = null; page = null; isReady = false;
    }

    browser = await puppeteer.launch({
      headless: false, // Show browser so user can scan QR
      defaultViewport: null,
      args: ['--no-sandbox','--disable-setuid-sandbox','--start-maximized']
    });

    page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    await page.goto('https://web.whatsapp.com', { waitUntil: 'networkidle2', timeout: 60000 });

    res.json({ success: true, message: 'WhatsApp Web launched. Please scan the QR code in the browser window.' });

    // Monitor for login in background
    waitForLogin();

  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// ─────────────────────────────────────────────
// ROUTE: Check if WhatsApp is logged in
// ─────────────────────────────────────────────
app.get('/status', async (req, res) => {
  if (!browser || !page) {
    return res.json({ ready: false, status: 'not_launched' });
  }
  res.json({ ready: isReady, status: isReady ? 'logged_in' : 'waiting_qr' });
});

async function waitForLogin() {
  if (!page) return;
  try {
    // Wait for the chat list to appear — means we're logged in
    await page.waitForSelector('[data-testid="chat-list"]', { timeout: 120000 });
    isReady = true;
    console.log('✅ WhatsApp Web — logged in!');
  } catch (e) {
    console.log('WhatsApp login wait timed out:', e.message);
  }
}

// ─────────────────────────────────────────────
// ROUTE: Send WhatsApp messages from CSV
// ─────────────────────────────────────────────
app.post('/send', upload.single('csv'), async (req, res) => {
  if (!browser || !page) return res.json({ success: false, error: 'Launch WhatsApp Web first.' });
  if (!isReady)          return res.json({ success: false, error: 'Scan the QR code first, then wait for WhatsApp to load.' });
  if (!req.file)         return res.json({ success: false, error: 'No CSV file uploaded.' });

  const { messageTemplate, delayMs } = req.body;
  const delay = parseInt(delayMs) || 5000;

  // Parse CSV
  let contacts;
  try {
    contacts = parse(req.file.buffer.toString(), {
      columns: true,
      skip_empty_lines: true,
      trim: true
    });
  } catch (e) {
    return res.json({ success: false, error: 'Invalid CSV: ' + e.message });
  }

  if (!contacts.length) return res.json({ success: false, error: 'CSV has no data rows.' });

  // Stream progress via SSE
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  send({ type: 'start', total: contacts.length });

  let sent = 0, failed = 0;

  for (let i = 0; i < contacts.length; i++) {
    const contact = contacts[i];

    // Flexible column names
    let phone   = (contact.phone || contact.Phone || contact.whatsapp || contact.WhatsApp || contact.number || '').toString().trim();
    const name  = contact.name || contact.Name || contact.company || contact.Company || 'Sir/Madam';
    const company = contact.company || contact.Company || contact.company_name || '';

    if (!phone) {
      send({ type: 'skip', index: i+1, total: contacts.length, name, reason: 'No phone number' });
      continue;
    }

    // Normalize phone: remove spaces/dashes, ensure starts with country code
    phone = phone.replace(/[\s\-\(\)\.]/g, '');
    if (phone.startsWith('0')) phone = '92' + phone.slice(1);   // Pakistan: 0300 → 92300
    if (!phone.startsWith('+')) phone = phone.replace(/^\+?/, '');

    const personalizedMsg = (messageTemplate || defaultWAMessage())
      .replace(/\{name\}/gi, name)
      .replace(/\{company\}/gi, company)
      .replace(/\{phone\}/gi, phone);

    try {
      // Navigate to chat
      const url = `https://web.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(personalizedMsg)}`;
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });

      // Wait for message input box
      await page.waitForSelector('[data-testid="conversation-compose-box-input"]', { timeout: 20000 });
      await sleep(1500);

      // Press Enter to send
      await page.keyboard.press('Enter');
      await sleep(2000);

      sent++;
      send({ type: 'sent', index: i+1, total: contacts.length, phone, name });

    } catch (e) {
      failed++;
      send({ type: 'failed', index: i+1, total: contacts.length, phone, name, error: e.message });
    }

    if (i < contacts.length - 1) await sleep(delay);
  }

  send({ type: 'done', sent, failed, total: contacts.length });
  res.end();
});

// ─────────────────────────────────────────────
// ROUTE: Close browser
// ─────────────────────────────────────────────
app.post('/close', async (req, res) => {
  if (browser) { try { await browser.close(); } catch(e) {} browser = null; page = null; isReady = false; }
  res.json({ success: true });
});

// ─────────────────────────────────────────────
// DEFAULT MESSAGE
// ─────────────────────────────────────────────
function defaultWAMessage() {
  return `Hello {name}! 🌞

I'm Muhammad Muti-ur-Rauf, a professional *Solar PV Designer* from Pakistan.

I specialize in:
🏭 Industrial Solar (100kW – 4MW+)
🏢 Commercial Solar (Hotels, Hospitals, Offices)
🏠 Residential Solar Systems

I have completed *49+ solar projects* with full PVsyst simulations and SketchUp 3D layouts.

📁 *View my portfolio:*
https://matirauf2020-prog.github.io/mati/projects.html

If your company needs a professional solar PV design, I offer a *free consultation*. Feel free to reply here! 

📱 +92 349 4348139`;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('\n╔════════════════════════════════════════════════╗');
  console.log(`║  PV WHATSAPP CAMPAIGN TOOL — READY             ║`);
  console.log(`║  Open: http://localhost:${PORT}                    ║`);
  console.log(`║                                                ║`);
  console.log(`║  STEPS:                                        ║`);
  console.log(`║  1. Click "Launch WhatsApp Web"                ║`);
  console.log(`║  2. Scan the QR code with your phone           ║`);
  console.log(`║  3. Upload your CSV file                       ║`);
  console.log(`║  4. Click "Send Messages" — fully automatic!   ║`);
  console.log('╚════════════════════════════════════════════════╝\n');
  const { exec } = require('child_process');
  exec(`start http://localhost:${PORT}`);
});
