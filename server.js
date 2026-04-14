require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');
const https = require('https');
const http = require('http');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.REDIRECT_URI || 'http://localhost:3001/auth/callback'
  );
}

// --- Auth ---

app.get('/auth/login', (req, res) => {
  const oauth2Client = createOAuthClient();
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ],
    prompt: 'consent'
  });
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect('/?error=access_denied');
  try {
    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: userInfo } = await oauth2.userinfo.get();
    req.session.tokens = tokens;
    req.session.user = { email: userInfo.email, name: userInfo.name, picture: userInfo.picture };
    res.redirect('/dashboard');
  } catch (err) {
    console.error('Auth callback error:', err.message);
    res.redirect('/?error=auth_failed');
  }
});

app.get('/auth/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

function requireAuth(req, res, next) {
  if (!req.session.tokens) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

// --- API ---

app.get('/api/user', requireAuth, (req, res) => res.json(req.session.user));

app.get('/api/subscriptions', requireAuth, async (req, res) => {
  try {
    const oauth2Client = createOAuthClient();
    oauth2Client.setCredentials(req.session.tokens);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    const queries = [
      'list:unsubscribe',
      'subject:unsubscribe',
      'subject:newsletter',
      'subject:digest',
      'subject:weekly',
      'subject:monthly',
      'subject:notification',
      'subject:update',
      'subject:confirm your',
      "subject:you're in",
      'subject:welcome to'
    ];

    const messageIds = new Set();
    for (const q of queries) {
      let pageToken = null;
      let fetched = 0;
      while (fetched < 500) {
        const params = { userId: 'me', q, maxResults: 100 };
        if (pageToken) params.pageToken = pageToken;
        const listRes = await gmail.users.messages.list(params);
        const msgs = listRes.data.messages || [];
        msgs.forEach(m => messageIds.add(m.id));
        fetched += msgs.length;
        if (!listRes.data.nextPageToken || msgs.length === 0) break;
        pageToken = listRes.data.nextPageToken;
      }
    }

    const ids = Array.from(messageIds).slice(0, 2000);
    const BATCH = 50;
    const senderMap = {};

    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(id =>
        gmail.users.messages.get({
          userId: 'me', id,
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'List-Unsubscribe', 'Date', 'List-ID']
        }).catch(() => null)
      ));

      for (const msg of results) {
        if (!msg) continue;
        const headers = msg.data.payload?.headers || [];
        const get = name => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '';

        const from = get('From');
        const subject = get('Subject');
        const listUnsubscribe = get('List-Unsubscribe');
        const listId = get('List-ID');
        const date = get('Date');
        const ts = parseInt(msg.data.internalDate || '0');

        if (!from) continue;

        const emailMatch = from.match(/<([^>]+)>/) || from.match(/([^\s]+@[^\s]+)/);
        const senderEmail = emailMatch ? emailMatch[1].toLowerCase().trim() : from.toLowerCase().trim();
        const senderName = from.replace(/<[^>]+>/, '').replace(/"/g, '').trim() || senderEmail;
        if (!senderEmail.includes('@')) continue;

        let unsubscribeUrl = null;
        if (listUnsubscribe) {
          const urlMatch = listUnsubscribe.match(/<(https?:\/\/[^>]+)>/);
          const mailMatch = listUnsubscribe.match(/<mailto:([^>]+)>/);
          if (urlMatch) unsubscribeUrl = urlMatch[1];
          else if (mailMatch) unsubscribeUrl = `mailto:${mailMatch[1]}`;
        }

        if (!senderMap[senderEmail]) {
          senderMap[senderEmail] = {
            email: senderEmail,
            name: senderName,
            count: 0,
            latestSubject: '',
            latestDate: date,
            earliestTs: ts,
            latestTs: ts,
            unsubscribeUrl,
            listId: listId || null,
            isSubscription: !!listUnsubscribe || !!listId
          };
        }

        const s = senderMap[senderEmail];
        s.count++;
        if (ts < s.earliestTs) s.earliestTs = ts;
        if (ts > s.latestTs) {
          s.latestTs = ts;
          s.latestSubject = subject;
          s.latestDate = date;
        }
        if (!s.unsubscribeUrl && unsubscribeUrl) s.unsubscribeUrl = unsubscribeUrl;
      }
    }

    // Calculate emails per week
    const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
    const subscriptions = Object.values(senderMap).map(s => {
      const msSpan = Math.max(MS_PER_WEEK, s.latestTs - s.earliestTs);
      const weeksSpan = msSpan / MS_PER_WEEK;
      s.emailsPerWeek = Math.round((s.count / weeksSpan) * 10) / 10;
      delete s.earliestTs;
      delete s.latestTs;
      return s;
    }).sort((a, b) => b.emailsPerWeek - a.emailsPerWeek);

    res.json({ total: subscriptions.length, scanned: ids.length, subscriptions });

  } catch (err) {
    console.error('Subscription scan error:', err.message);
    if (err.code === 401 || (err.message && err.message.includes('invalid_grant'))) {
      req.session.destroy();
      return res.status(401).json({ error: 'Session expired, please log in again' });
    }
    res.status(500).json({ error: 'Failed to scan subscriptions: ' + err.message });
  }
});

// Unsubscribe endpoint
app.post('/api/unsubscribe', requireAuth, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Missing url' });

  try {
    if (url.startsWith('mailto:')) {
      // Send unsubscribe email via Gmail API
      const oauth2Client = createOAuthClient();
      oauth2Client.setCredentials(req.session.tokens);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

      const mailtoStr = url.slice(7);
      const qIdx = mailtoStr.indexOf('?');
      const to = qIdx === -1 ? mailtoStr : mailtoStr.slice(0, qIdx);
      const params = new URLSearchParams(qIdx === -1 ? '' : mailtoStr.slice(qIdx + 1));
      const subject = params.get('subject') || 'Unsubscribe';
      const body = params.get('body') || 'Please unsubscribe me from this mailing list.';

      const raw = Buffer.from(
        `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`
      ).toString('base64url');

      await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
      return res.json({ success: true, method: 'email' });
    }

    // HTTP unsubscribe: try POST (RFC 8058 one-click), fallback to GET
    const result = await httpRequest(url, 'POST', 'List-Unsubscribe=One-Click');
    if (result.ok) return res.json({ success: true, method: 'POST', status: result.status });

    const fallback = await httpRequest(url, 'GET');
    if (fallback.ok) return res.json({ success: true, method: 'GET', status: fallback.status });

    res.json({ success: false, error: `HTTP ${fallback.status}` });

  } catch (err) {
    console.error('Unsubscribe error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

function httpRequest(url, method, body) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const mod = parsed.protocol === 'https:' ? https : http;
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (body) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = mod.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method, headers
      }, (resp) => {
        resp.resume();
        // Follow one redirect
        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
          httpRequest(resp.headers.location, 'GET').then(resolve);
        } else {
          resolve({ ok: resp.statusCode >= 200 && resp.statusCode < 400, status: resp.statusCode });
        }
      });
      req.on('error', () => resolve({ ok: false, status: 0 }));
      req.setTimeout(10000, () => { req.destroy(); resolve({ ok: false, status: 0 }); });
      if (body) req.write(body);
      req.end();
    } catch {
      resolve({ ok: false, status: 0 });
    }
  });
}

app.get('/dashboard', (req, res) => {
  if (!req.session.tokens) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.listen(PORT, () => {
  console.log(`\nGmail Subscriptions running at http://localhost:${PORT}\n`);
});
