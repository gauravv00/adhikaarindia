import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { config } from './config.js';
import { stripEmDashes } from './aiFormatter.js';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YT_UPLOAD_MULTIPART_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status';
const YT_UPLOAD_INIT_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const MULTIPART_MAX_BYTES = 10 * 1024 * 1024; // 10 MB (15s Shorts are ~1.5-3 MB)
const YT_TIMEOUT_MS = 60_000;

const PRESERVE_ACRONYMS = new Set([
  'RBI', 'UPI', 'ISRO', 'SC', 'HC', 'EU', 'US', 'USA', 'UK', 'UAE', 'UN', 'IMF', 'WHO', 'WTO',
  'IPL', 'ODI', 'T20', 'BCCI', 'ICC', 'F1', 'RCB', 'CSK', 'MI', 'SRK', 'OTT', 'PSL', 'WPL',
  'AI', 'EV', 'GST', 'UIDAI', 'FIR', 'GDP', 'PM', 'CM', 'CJI', 'MP', 'MLA', 'BJP', 'INC', 'AAP',
  'ED', 'CBI', 'NIA', 'SEBI', 'TRAI', 'DRDO', 'NASA', 'G20', 'BRICS', 'SIM', 'SMS', '5G', '6G',
  'EPFO', 'ITR', 'PAN', 'KYC', 'NPS', 'EMI', 'NRI', 'NCPCR', 'NDTV', 'TOI', 'PIB', 'ANI', 'PTI',
  'CEO', 'IPO', 'FTA', 'LAC', 'LOC', 'BSF', 'IAF', 'NSG', 'CRPF', 'BNS', 'PIL', 'RTI', 'CR',
  'U-19', 'R-DAY', 'FDA', 'NATO', 'QUAD', 'G7', 'CCTV', 'ATM', 'FASTAG',
  'MHA', 'OCI', 'DTC', 'SBI', 'LIC', 'UPSC', 'NEET', 'JEE', 'IIT', 'IIM',
]);

const MINOR_TITLE_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'off', 'on', 'or', 'per', 'the', 'to', 'vs', 'with',
]);

export function isYoutubeConfigured() {
  return Boolean(
    config.enableYoutubeShorts &&
      config.ytClientId &&
      config.ytClientSecret &&
      config.ytRefreshToken
  );
}

function toBroadcastTitleCase(raw = '') {
  const words = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

  return words
    .map((token, idx) => {
      const m = token.match(/^([^A-Za-z0-9₹$%]*)([A-Za-z0-9₹$%'-]+)([^A-Za-z0-9₹$%]*)$/);
      if (!m) return token;
      const [, prefix, core, suffix] = m;
      const upper = core.toUpperCase();

      if (PRESERVE_ACRONYMS.has(upper)) {
        return `${prefix}${upper}${suffix}`;
      }
      if (upper.length >= 3 && upper.endsWith('S') && PRESERVE_ACRONYMS.has(upper.slice(0, -1))) {
        return `${prefix}${upper.slice(0, -1)}s${suffix}`;
      }
      // Keep currency / numbers with suffix intact (₹76,000, $50M, 84%, 3rd)
      if (/^[₹$]?\d/.test(core)) {
        return `${prefix}${core.toLowerCase()}${suffix}`;
      }
      const lower = core.toLowerCase();
      if (idx > 0 && MINOR_TITLE_WORDS.has(lower) && !prefix.includes(':')) {
        return `${prefix}${lower}${suffix}`;
      }
      // Preserve hyphenated words like "Make-in-India" / "U-19"
      const cased = lower.replace(/(^|[-'])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
      return `${prefix}${cased}${suffix}`;
    })
    .join(' ');
}

function resolveYoutubeCategoryId(genre = '') {
  const g = String(genre || '').toLowerCase();
  if (g === 'culture_cinema_creators' || g === 'cinema_film') return '24'; // Entertainment
  if (g === 'india_sports_pride' || g === 'sports_strategy' || g === 'motorsport') return '17'; // Sports
  if (g === 'tech_isro_future' || g === 'science_innovation') return '28'; // Science & Technology
  return '25'; // News & Politics
}

function extractHashtags(text = '') {
  const matches = String(text || '').match(/#[A-Za-z0-9_]+/g) || [];
  return [...new Set(matches.map((t) => t.slice(1).trim()).filter((t) => t.length >= 2))];
}

/**
 * Adapts an Instagram editorial package into clean YouTube Shorts metadata:
 *  - Readable broadcast title (<= 100 chars, ending with #Shorts)
 *  - Description stripped of IG-only cues ("in caption ↓", "share to Story", "DM this")
 *  - Dynamic YouTube categoryId (News/Entertainment/Sports/Tech) + SEO tags
 */
export function buildShortsMetadata(editorial = {}, article = {}) {
  const rawHeadline = stripEmDashes(String(editorial.headline || article.title || 'India News Update')).trim();
  const casedTitle = toBroadcastTitleCase(rawHeadline);
  const suffix = ' #Shorts';
  const maxBaseLen = 100 - suffix.length;
  let baseTitle = casedTitle;
  if (baseTitle.length > maxBaseLen) {
    const sliced = baseTitle.slice(0, maxBaseLen).trim();
    const lastSpace = sliced.lastIndexOf(' ');
    baseTitle = lastSpace > maxBaseLen * 0.6 ? sliced.slice(0, lastSpace).trim() : sliced;
  }
  const title = `${baseTitle}${suffix}`;

  const cleanSource = String(article.source || '')
    .split(' - ')[0]
    .trim();

  // Clean Instagram caption lines for YouTube Shorts viewers (strip IG-only cues & em dashes)
  const rawCaption = stripEmDashes(String(editorial.instagram_caption || '')).trim();
  const captionLines = rawCaption
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return true;
      // Drop IG-only hashtag footer line (we rebuild clean Shorts tags below)
      if (/^(#[A-Za-z0-9_]+\s*){2,}$/.test(line)) return false;
      // Drop IG-only follow/Story/caption-pointer boilerplate
      if (/follow\s+@theadhikarindia/i.test(line)) return false;
      if (/share\s+(this\s+)?to\s+(your\s+)?story/i.test(line)) return false;
      if (/full\s+steps\s+in\s+caption/i.test(line)) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/\bDM\s+this\s+to\b/gi, 'Share this with')
        .replace(/\bsend\s+this\s+to\b/gi, 'Share this with')
        .replace(/^Source:\s*([^\n–—-]+?)\s*[-–—]\s*.+$/i, (_, pub) => `Source: ${pub.trim()}`)
    );

  // Collapse multiple consecutive blank lines
  const normalizedBody = [];
  for (const line of captionLines) {
    if (!line && (normalizedBody.length === 0 || normalizedBody[normalizedBody.length - 1] === '')) {
      continue;
    }
    normalizedBody.push(line);
  }
  while (normalizedBody.length > 0 && normalizedBody[normalizedBody.length - 1] === '') {
    normalizedBody.pop();
  }

  const isHindi = String(editorial?.language || 'en').toLowerCase() === 'hi';
  const igTags = extractHashtags(rawCaption).filter(
    (t) => !['reels', 'instareels', 'instagramreels', 'fyp'].includes(t.toLowerCase())
  );
  const footerHashtags = [
    '#Shorts',
    ...(isHindi ? ['#HindiNews'] : []),
    '#IndiaNews',
    '#TheAdhikarIndia',
    ...igTags
      .filter((t) => !['shorts', 'indianews', 'theadhikarindia', 'hindinews'].includes(t.toLowerCase()))
      .slice(0, 3)
      .map((t) => `#${t}`),
  ];

  const descParts = [];
  if (normalizedBody.length > 0) {
    descParts.push(normalizedBody.join('\n'));
  } else if (editorial.subheadline) {
    descParts.push(editorial.subheadline);
  }

  if (cleanSource && !descParts.join('\n').toLowerCase().includes('source:')) {
    descParts.push(`Source: ${cleanSource}`);
  }

  descParts.push(
    [
      'Subscribe to The Adhikar India for daily 15-second verified Indian news briefs.',
      'Follow on Instagram: https://instagram.com/theadhikarindia',
    ].join('\n')
  );
  descParts.push(footerHashtags.join(' '));

  const description = descParts.join('\n\n').slice(0, 4900).trim();

  // Build deduplicated YouTube tags list (strictly <= 450 chars combined per YouTube API limit)
  const rawTags = [
    'India News',
    'The Adhikar India',
    'Shorts',
    'Breaking News India',
    editorial.category_tag,
    editorial.series_label,
    ...igTags,
  ]
    .map((t) => String(t || '').replace(/[<>]/g, '').trim())
    .filter((t) => t.length >= 2 && t.length <= 35);

  const tags = [];
  const seenLower = new Set();
  let tagChars = 0;
  for (const tag of rawTags) {
    const key = tag.toLowerCase();
    if (seenLower.has(key)) continue;
    if (tagChars + tag.length + 2 > 440 || tags.length >= 14) break;
    seenLower.add(key);
    tags.push(tag);
    tagChars += tag.length + 2;
  }

  const categoryId = resolveYoutubeCategoryId(article.genre || article.genreHint);
  const privacyStatus = ['public', 'unlisted', 'private'].includes(config.ytPrivacyStatus)
    ? config.ytPrivacyStatus
    : 'public';

  return {
    title,
    description,
    tags,
    categoryId,
    privacyStatus,
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = YT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function refreshAccessToken() {
  const body = new URLSearchParams({
    client_id: config.ytClientId,
    client_secret: config.ytClientSecret,
    refresh_token: config.ytRefreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetchWithTimeout(
    OAUTH_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    20_000
  );

  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    const errCode = json.error || `HTTP ${res.status}`;
    const errDesc = json.error_description || JSON.stringify(json);
    const hint =
      errCode === 'invalid_grant'
        ? ' (Refresh token expired/revoked — ensure Google Cloud OAuth Consent Screen is published "In Production" and re-run `npm run youtube:auth`.)'
        : '';
    throw new Error(`YouTube OAuth token refresh failed (${errCode}): ${errDesc}${hint}`);
  }

  return json.access_token;
}

function sendRawRequest(urlStr, { method = 'POST', headers = {}, body = null, timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.request(
      parsed,
      {
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            headers: res.headers || {},
            text,
          });
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Builds an RFC 2387 multipart/related payload (JSON metadata + raw MP4 bytes) for YouTube Data API v3.
 * Single atomic HTTP POST guarantees YouTube NEVER creates a stuck 0-byte "Processing will begin shortly" shell.
 */
export function buildMultipartRelatedBody(payload, videoBytes, boundary = `adhikar_${crypto.randomBytes(12).toString('hex')}`) {
  const jsonPart = Buffer.from(
    [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(payload),
      `--${boundary}`,
      'Content-Type: video/mp4',
      'Content-Transfer-Encoding: binary',
      '',
      '',
    ].join('\r\n'),
    'utf8'
  );
  const closingPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    boundary,
    body: Buffer.concat([jsonPart, videoBytes, closingPart]),
  };
}

/**
 * Publishes an already-rendered 9:16 MP4 Reel to YouTube Shorts via the free YouTube Data API v3.
 * Uses single-request atomic `uploadType=multipart` over native `node:https` for all Shorts <= 10 MB
 * (eliminating Node 22 undici resumable PUT issues and 0-byte ghost videos), with authenticated
 * resumable fallback for larger files. Strictly non-fatal when wrapped by callers.
 */
export async function publishShortToYouTube({
  videoPath,
  editorial,
  article,
  privacyStatus = null,
  uploadBaseUrl = null,
}) {
  if (!isYoutubeConfigured()) {
    return { skipped: true, reason: 'YouTube Shorts credentials not configured or disabled' };
  }
  if (!videoPath) {
    return { skipped: true, reason: 'No videoPath available for YouTube Shorts upload' };
  }

  const videoBytes = await fs.readFile(videoPath);
  if (!videoBytes || videoBytes.length < 10_000) {
    throw new Error(`Video file too small or unreadable for YouTube Shorts: ${videoPath}`);
  }

  const meta = buildShortsMetadata(editorial, article);
  if (privacyStatus && ['public', 'unlisted', 'private'].includes(privacyStatus)) {
    meta.privacyStatus = privacyStatus;
  }

  const accessToken = await refreshAccessToken();

  const payload = {
    snippet: {
      title: meta.title,
      description: meta.description,
      tags: meta.tags,
      categoryId: meta.categoryId,
      defaultLanguage: 'en-IN',
      defaultAudioLanguage: 'en',
    },
    status: {
      privacyStatus: meta.privacyStatus,
      selfDeclaredMadeForKids: false,
      embeddable: true,
      publicStatsViewable: true,
    },
  };

  const multipartUrl = uploadBaseUrl
    ? `${uploadBaseUrl}?uploadType=multipart&part=snippet,status`
    : YT_UPLOAD_MULTIPART_URL;
  const resumableInitUrl = uploadBaseUrl
    ? `${uploadBaseUrl}?uploadType=resumable&part=snippet,status`
    : YT_UPLOAD_INIT_URL;

  // Fast atomic path for all Shorts <= 10 MB: single multipart/related POST (zero ghost videos possible)
  if (videoBytes.length <= MULTIPART_MAX_BYTES) {
    const { boundary, body } = buildMultipartRelatedBody(payload, videoBytes);
    let lastErr = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await sendRawRequest(multipartUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
            'Content-Length': String(body.length),
          },
          body,
          timeoutMs: 90_000,
        });

        let json = {};
        try {
          json = res.text ? JSON.parse(res.text) : {};
        } catch {
          json = { raw: res.text.slice(0, 300) };
        }

        if (!res.ok || !json.id) {
          const isQuota = /quotaExceeded/i.test(res.text);
          const err = new Error(
            `YouTube multipart upload failed (HTTP ${res.status}${isQuota ? ', daily 10,000-unit quota exceeded' : ''}): ${json?.error?.message || res.text.slice(0, 300)}`
          );
          err.isQuotaError = isQuota;
          if (res.status >= 500 && attempt < 2) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          throw err;
        }

        return {
          skipped: false,
          videoId: json.id,
          url: `https://www.youtube.com/shorts/${json.id}`,
          title: meta.title,
          categoryId: meta.categoryId,
          privacyStatus: meta.privacyStatus,
        };
      } catch (err) {
        lastErr = err;
        if (attempt < 2 && /timed out|ECONNRESET|ETIMEDOUT|socket hang up/i.test(err.message || '')) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        throw err;
      }
    }

    throw lastErr || new Error('YouTube Shorts multipart upload failed.');
  }

  // Fallback for large files (> 10 MB): authenticated resumable upload with explicit Content-Range
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const initRes = await sendRawRequest(resumableInitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': String(jsonBuf.length),
      'X-Upload-Content-Length': String(videoBytes.length),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: jsonBuf,
    timeoutMs: 25_000,
  });

  if (!initRes.ok) {
    const isQuota = /quotaExceeded/i.test(initRes.text);
    const err = new Error(
      `YouTube upload init failed (HTTP ${initRes.status}${isQuota ? ', daily 10,000-unit quota exceeded' : ''}): ${initRes.text.slice(0, 400)}`
    );
    err.isQuotaError = isQuota;
    throw err;
  }

  const uploadUrl = initRes.headers.location;
  if (!uploadUrl) {
    throw new Error('YouTube upload init succeeded but returned no resumable Location header.');
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const uploadRes = await sendRawRequest(uploadUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'video/mp4',
          'Content-Length': String(videoBytes.length),
          'Content-Range': `bytes 0-${videoBytes.length - 1}/${videoBytes.length}`,
        },
        body: videoBytes,
        timeoutMs: 90_000,
      });

      let uploadJson = {};
      try {
        uploadJson = uploadRes.text ? JSON.parse(uploadRes.text) : {};
      } catch {
        uploadJson = { raw: uploadRes.text.slice(0, 300) };
      }

      if (!uploadRes.ok || !uploadJson.id) {
        const err = new Error(
          `YouTube binary upload failed (HTTP ${uploadRes.status}): ${uploadJson?.error?.message || uploadRes.text.slice(0, 300)}`
        );
        if (uploadRes.status >= 500 && attempt < 2) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        throw err;
      }

      return {
        skipped: false,
        videoId: uploadJson.id,
        url: `https://www.youtube.com/shorts/${uploadJson.id}`,
        title: meta.title,
        categoryId: meta.categoryId,
        privacyStatus: meta.privacyStatus,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2 && /timed out|ECONNRESET|ETIMEDOUT|socket hang up/i.test(err.message || '')) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('YouTube Shorts upload failed.');
}

/**
 * Fetches views, likes, comments, and live privacyStatus for up to 50 YouTube Shorts per batch
 * using YouTube Data API v3 videos.list (costs only 1 quota unit per 50 videos).
 * Returns an empty object when YouTube Shorts is not configured.
 */
export async function fetchYoutubeVideoStats(videoIds = []) {
  if (!isYoutubeConfigured()) return {};
  const uniqueIds = [...new Set((Array.isArray(videoIds) ? videoIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return {};

  const accessToken = await refreshAccessToken();
  const statsMap = {};
  const checkedAt = new Date().toISOString();

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const batch = uniqueIds.slice(i, i + 50);
    const url = `https://www.googleapis.com/youtube/v3/videos?part=statistics,status&id=${encodeURIComponent(
      batch.join(',')
    )}`;
    const res = await fetchWithTimeout(
      url,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      20_000
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`YouTube stats fetch failed (HTTP ${res.status}): ${json?.error?.message || JSON.stringify(json).slice(0, 200)}`);
    }
    for (const item of json.items || []) {
      const s = item.statistics || {};
      statsMap[item.id] = {
        views: Number(s.viewCount || 0),
        likes: Number(s.likeCount || 0),
        comments: Number(s.commentCount || 0),
        privacyStatus: item.status?.privacyStatus || null,
        lastChecked: checkedAt,
      };
    }
  }

  return statsMap;
}
