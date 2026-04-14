# Setup Instructions

## 1. Create Google Cloud credentials

1. Go to https://console.cloud.google.com/
2. Create a new project (or use an existing one)
3. Go to **APIs & Services → Library** and enable **Gmail API**
4. Go to **APIs & Services → OAuth consent screen**
   - Choose **External**
   - Fill in app name (e.g. "Subscription Viewer") and your email
   - Add scope: `https://www.googleapis.com/auth/gmail.readonly`
   - Add your Gmail as a **Test user**
5. Go to **APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID**
   - Application type: **Web application**
   - Authorized redirect URIs: `http://localhost:3000/auth/callback`
   - Copy the **Client ID** and **Client Secret**

## 2. Configure the app

Copy `.env.example` to `.env` and fill in your values:

```
GOOGLE_CLIENT_ID=your_client_id_here
GOOGLE_CLIENT_SECRET=your_client_secret_here
REDIRECT_URI=http://localhost:3000/auth/callback
SESSION_SECRET=any_random_string_here
PORT=3000
```

## 3. Run the app

```bash
npm start
```

Then open http://localhost:3000 in your browser.
