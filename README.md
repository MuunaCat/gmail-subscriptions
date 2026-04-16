# Gmail Subscription Manager 📬

> ⚠️ **UNFINISHED** — work in progress

A web app that scans your Gmail inbox for newsletters and subscription emails,
shows you who sends the most, and lets you unsubscribe with one click.

## What it does

- Sign in with your Google account
- Scans your inbox using common newsletter search terms
- Groups emails by sender and calculates how often they email you
- Shows an unsubscribe button for any sender that includes an unsubscribe link
- Supports both HTTP unsubscribe links and `mailto:` unsubscribe methods

## What's missing / TODO

- [ ] Permanent public URL via Cloudflare Tunnel (needs setup)
- [ ] Bulk unsubscribe (select many and unsubscribe all at once)
- [ ] Mark senders as "keep" so they don't show up again
- [ ] Progress bar while scanning (scan can take a while)
- [ ] Persistent login (tokens currently lost on server restart)

## Setup

1. Create a project in Google Cloud Console and enable the Gmail API
2. Create OAuth 2.0 credentials and set the redirect URI to `http://localhost:3001/auth/callback`
3. Copy `.env.example` to `.env` and fill in your credentials
4. `npm install`
5. `node server.js`
6. Open `http://localhost:3001`

## Environment variables

| Variable | What it is |
|---|---|
| `GOOGLE_CLIENT_ID` | From Google Cloud Console |
| `GOOGLE_CLIENT_SECRET` | From Google Cloud Console |
| `REDIRECT_URI` | `http://localhost:3001/auth/callback` |
| `SESSION_SECRET` | Any random string |
| `PORT` | Server port (default: 3001) |
