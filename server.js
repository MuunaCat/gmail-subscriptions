// This is the backend server for the Gmail Subscription Manager.
// It handles Google login, scans your inbox for newsletters,
// and lets you unsubscribe from them.

require('dotenv').config(); // load API keys and secrets from the .env file
const express  = require('express');           // the web server framework
const session  = require('express-session');   // keeps users logged in between requests
const { google } = require('googleapis');      // connects to Gmail via Google's API
const https    = require('https');             // makes HTTPS requests (for unsubscribe links)
const http     = require('http');              // makes HTTP requests (fallback)
const path     = require('path');              // helps with file paths

const app  = express();
const PORT = process.env.PORT || 3001;

// Set up sessions so the server remembers who is logged in
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 } // session lasts 24 hours
}));

app.use(express.json());                                      // lets us read JSON from requests
app.use(express.static(path.join(__dirname, 'public')));      // serve the frontend files

// Creates a fresh Google OAuth client using credentials from .env
function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.REDIRECT_URI || 'http://localhost:3001/auth/callback'
  );
}

// ─── Login / Logout ───────────────────────────────────────────────────────────

// Redirect the user to Google's login page
app.get('/auth/login', (req, res) => {
  const oauth2Client = createOAuthClient();
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline', // request a refresh token so the session can be renewed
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

// Google redirects here after the user logs in
app.get('/auth/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect('/?error=access_denied');
  try {
    const oauth2Client = createOAuthClient();
    const { tokens } = await oauth2Client.getToken(code); // exchange the code for tokens
    oauth2Client.setCredentials(tokens);

    // Fetch the user's name and profile picture
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: userInfo } = await oauth2.userinfo.get();

    // Save tokens and user info in the session
    req.session.tokens = tokens;
    req.session.user   = { email: userInfo.email, name: userInfo.name, picture: userInfo.picture };
    res.redirect('/dashboard');
  } catch (err) {
    console.error('Auth callback error:', err.message);
    res.redirect('/?error=auth_failed');
  }
});

// Clear the session and send the user back to the home page
app.get('/auth/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// Middleware that blocks any route that requires a logged-in user
function requireAuth(req, res, next) {
  if (!req.session.tokens) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

// ─── API Routes ───────────────────────────────────────────────────────────────

// Returns the logged-in user's basic info
app.get('/api/user', requireAuth, (req, res) => res.json(req.session.user));

// Scans the inbox for newsletters and subscription emails
app.get('/api/subscriptions', requireAuth, async (req, res) => {
  try {
    const oauth2Client = createOAuthClient();
    oauth2Client.setCredentials(req.session.tokens);
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    // Search terms that commonly appear in newsletter/subscription emails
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

    // Collect unique message IDs from all searches
    const messageIds = new Set();
    for (const q of queries) {
      let pageToken = null;
      let fetched   = 0;
      while (fetched < 500) {
        const params = { userId: 'me', q, maxResults: 100 };
        if (pageToken) params.pageToken = pageToken;
        const listRes = await gmail.users.messages.list(params);
        const msgs    = listRes.data.messages || [];
        msgs.forEach(m => messageIds.add(m.id));
        fetched += msgs.length;
        if (!listRes.data.nextPageToken || msgs.length === 0) break;
        pageToken = listRes.data.nextPageToken;
      }
    }

    // Fetch metadata (headers only, not full body) for up to 2000 messages
    const ids  = Array.from(messageIds).slice(0, 2000);
    const BATCH = 50; // fetch 50 at a time to avoid rate limits
    const senderMap = {}; // groups messages by sender email

    for (let i = 0; i < ids.length; i += BATCH) {
      const batch   = ids.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(id =>
        gmail.users.messages.get({
          userId: 'me', id,
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'List-Unsubscribe', 'Date', 'List-ID']
        }).catch(() => null) // skip messages that fail to load
      ));

      for (const msg of results) {
        if (!msg) continue;
        const headers = msg.data.payload?.headers || [];

        // Helper to find a header value by name
        const get = name => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || '';

        const from           = get('From');
        const subject        = get('Subject');
        const listUnsubscribe = get('List-Unsubscribe');
        const listId         = get('List-ID');
        const date           = get('Date');
        const ts             = parseInt(msg.data.internalDate || '0'); // timestamp in ms

        if (!from) continue;

        // Extract just the email address from the "From" field (e.g. "Name <email@example.com>")
        const emailMatch  = from.match(/<([^>]+)>/) || from.match(/([^\s]+@[^\s]+)/);
        const senderEmail = emailMatch ? emailMatch[1].toLowerCase().trim() : from.toLowerCase().trim();
        const senderName  = from.replace(/<[^>]+>/, '').replace(/"/g, '').trim() || senderEmail;
        if (!senderEmail.includes('@')) continue;

        // Try to extract the unsubscribe URL from the List-Unsubscribe header
        let unsubscribeUrl = null;
        if (listUnsubscribe) {
          const urlMatch  = listUnsubscribe.match(/<(https?:\/\/[^>]+)>/);
          const mailMatch = listUnsubscribe.match(/<mailto:([^>]+)>/);
          if (urlMatch)       unsubscribeUrl = urlMatch[1];
          else if (mailMatch) unsubscribeUrl = `mailto:${mailMatch[1]}`;
        }

        // Create a new entry for this sender, or update the existing one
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
        if (ts < s.earliestTs) s.earliestTs = ts; // track the oldest email from this sender
        if (ts > s.latestTs) {
          s.latestTs      = ts;
          s.latestSubject = subject;
          s.latestDate    = date;
        }
        if (!s.unsubscribeUrl && unsubscribeUrl) s.unsubscribeUrl = unsubscribeUrl;
      }
    }

    // Calculate how many emails per week each sender sends on average
    const MS_PER_WEEK   = 7 * 24 * 60 * 60 * 1000;
    const subscriptions = Object.values(senderMap).map(s => {
      const msSpan       = Math.max(MS_PER_WEEK, s.latestTs - s.earliestTs);
      const weeksSpan    = msSpan / MS_PER_WEEK;
      s.emailsPerWeek    = Math.round((s.count / weeksSpan) * 10) / 10;
      delete s.earliestTs;
      delete s.latestTs;
      return s;
    }).sort((a, b) => b.emailsPerWeek - a.emailsPerWeek); // most frequent senders first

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

// ─── Unsubscribe ──────────────────────────────────────────────────────────────

// Attempts to unsubscribe from a sender using their unsubscribe URL
app.post('/api/unsubscribe', requireAuth, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Missing url' });

  try {
    if (url.startsWith('mailto:')) {
      // The unsubscribe method is email — send an unsubscribe email via Gmail
      const oauth2Client = createOAuthClient();
      oauth2Client.setCredentials(req.session.tokens);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

      // Parse the mailto: URL to extract the address, subject, and body
      const mailtoStr = url.slice(7);
      const qIdx      = mailtoStr.indexOf('?');
      const to        = qIdx === -1 ? mailtoStr : mailtoStr.slice(0, qIdx);
      const params    = new URLSearchParams(qIdx === -1 ? '' : mailtoStr.slice(qIdx + 1));
      const subject   = params.get('subject') || 'Unsubscribe';
      const body      = params.get('body')    || 'Please unsubscribe me from this mailing list.';

      // Encode the email as base64 (required by Gmail API)
      const raw = Buffer.from(
        `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`
      ).toString('base64url');

      await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
      return res.json({ success: true, method: 'email' });
    }

    // The unsubscribe method is a link — try POST first (RFC 8058 one-click), then GET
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

// Makes an HTTP or HTTPS request and returns whether it succeeded
function httpRequest(url, method, body) {
  return new Promise((resolve) => {
    try {
      const parsed  = new URL(url);
      const mod     = parsed.protocol === 'https:' ? https : http;
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (body) {
        headers['Content-Type']   = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = mod.request({
        hostname: parsed.hostname,
        port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path:     parsed.pathname + parsed.search,
        method, headers
      }, (resp) => {
        resp.resume();
        // Follow one redirect if we get a 3xx response
        if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
          httpRequest(resp.headers.location, 'GET').then(resolve);
        } else {
          resolve({ ok: resp.statusCode >= 200 && resp.statusCode < 400, status: resp.statusCode });
        }
      });
      req.on('error', () => resolve({ ok: false, status: 0 }));
      req.setTimeout(10000, () => { req.destroy(); resolve({ ok: false, status: 0 }); }); // 10s timeout
      if (body) req.write(body);
      req.end();
    } catch {
      resolve({ ok: false, status: 0 });
    }
  });
}

// Serve the dashboard page (only if logged in)
app.get('/dashboard', (req, res) => {
  if (!req.session.tokens) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// Start the server
app.listen(PORT, () => {
  console.log(`\nGmail Subscriptions running at http://localhost:${PORT}\n`);
});
