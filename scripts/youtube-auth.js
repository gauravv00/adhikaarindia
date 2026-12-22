import http from 'node:http';
import { config } from '../src/config.js';

const PORT = 3847;
const REDIRECT_URI = `http://localhost:${PORT}/oauth2callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
].join(' ');

async function exchangeCodeForTokens(code) {
  const body = new URLSearchParams({
    code,
    client_id: config.ytClientId,
    client_secret: config.ytClientSecret,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code',
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.json();
  if (!res.ok || !json.access_token) {
    throw new Error(`Token exchange failed: ${JSON.stringify(json)}`);
  }
  return json;
}

async function fetchConnectedChannel(accessToken) {
  try {
    const res = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const json = await res.json();
    const ch = json?.items?.[0];
    if (!ch) return null;
    return {
      id: ch.id,
      title: ch.snippet?.title || 'Unknown Channel',
      handle: ch.snippet?.customUrl || '',
    };
  } catch {
    return null;
  }
}

async function main() {
  if (!config.ytClientId || !config.ytClientSecret) {
    console.error('\n❌ Missing YT_CLIENT_ID or YT_CLIENT_SECRET in your .env file.\n');
    console.log('Quick 3-minute Google Cloud setup:');
    console.log('  1. Go to https://console.cloud.google.com/ -> Create/select a project.');
    console.log('  2. APIs & Services -> Library -> Enable "YouTube Data API v3".');
    console.log('  3. APIs & Services -> OAuth consent screen -> External -> Fill App Name -> Publish App ("In Production" so refresh tokens NEVER expire every 7 days!).');
    console.log(`  4. APIs & Services -> Credentials -> Create Credentials -> OAuth client ID -> "Web application" -> Add Authorized redirect URI: ${REDIRECT_URI}`);
    console.log('  5. Copy Client ID & Client Secret into .env as YT_CLIENT_ID and YT_CLIENT_SECRET, then re-run: npm run youtube:auth\n');
    process.exit(1);
  }

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', config.ytClientId);
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', SCOPES);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
    if (reqUrl.pathname !== '/oauth2callback') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const errParam = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');

    if (errParam || !code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h2>Authorization failed: ${errParam || 'missing code'}</h2>`);
      server.close();
      process.exit(1);
    }

    try {
      const tokens = await exchangeCodeForTokens(code);
      const channel = await fetchConnectedChannel(tokens.access_token);

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<h2>✅ YouTube Shorts Connected!</h2><p>Channel: <b>${channel ? `${channel.title} (${channel.handle || channel.id})` : 'Verified'}</b></p><p>You can close this tab and return to your terminal.</p>`
      );

      console.log('\n✅ YouTube OAuth Authorization Successful!');
      if (channel) {
        console.log(`   Channel: ${channel.title} (${channel.handle || channel.id})`);
      }
      if (!tokens.refresh_token) {
        console.warn(
          '\n⚠️ Google did not return a refresh_token (happens if already granted). Revoke access at https://myaccount.google.com/permissions and re-run `npm run youtube:auth`.'
        );
      } else {
        console.log('\nAdd these 3 values to your .env AND GitHub Actions Secrets:\n');
        console.log(`YT_CLIENT_ID=${config.ytClientId}`);
        console.log(`YT_CLIENT_SECRET=${config.ytClientSecret}`);
        console.log(`YT_REFRESH_TOKEN=${tokens.refresh_token}`);
        console.log('\n⚠️ IMPORTANT: Ensure your Google Cloud OAuth Consent Screen is set to "In Production" (not "Testing"), otherwise Google revokes refresh tokens every 7 days!\n');
      }

      server.close(() => process.exit(0));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Token exchange error: ${err.message}`);
      console.error('\n❌', err.message);
      server.close(() => process.exit(1));
    }
  });

  server.listen(PORT, () => {
    console.log('\n=== The Adhikar India — YouTube Shorts OAuth Setup ===\n');
    console.log(`Listening on ${REDIRECT_URI}`);
    console.log('\n1. Open this URL in your browser and sign into your YouTube channel account:\n');
    console.log(authUrl.toString());
    console.log('\n2. Approve access — this script will capture your YT_REFRESH_TOKEN automatically.\n');
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
