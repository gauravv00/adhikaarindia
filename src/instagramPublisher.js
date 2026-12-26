import { v2 as cloudinary } from 'cloudinary';
import sharp from 'sharp';
import { config, requireEnv } from './config.js';

const GRAPH_TIMEOUT_MS = 30_000;
const TRANSIENT_META_CODES = new Set([1, 2, 4, 17, 341, 2207050]);
const FATAL_META_CODES = new Set([190, 10, 200, 368]);

let cloudinaryConfigured = false;

function configureCloudinary() {
  if (cloudinaryConfigured) return;
  requireEnv(['CLOUDINARY_URL']);
  const parsed = new URL(config.cloudinaryUrl.trim());
  if (parsed.protocol !== 'cloudinary:' || !parsed.hostname || !parsed.username || !parsed.password) {
    throw new Error('Invalid CLOUDINARY_URL format. Expected cloudinary://<API_KEY>:<API_SECRET>@<CLOUD_NAME>');
  }
  cloudinary.config({
    cloud_name: parsed.hostname,
    api_key: decodeURIComponent(parsed.username),
    api_secret: decodeURIComponent(parsed.password),
    secure: true,
  });
  cloudinaryConfigured = true;
}

function formatMetaError(label, res, json) {
  const err = json?.error;
  if (!err) {
    return new Error(`${label} failed (HTTP ${res.status}): ${JSON.stringify(json)}`);
  }
  const parts = [
    `${label} failed (HTTP ${res.status}`,
    err.code !== undefined ? `code=${err.code}` : null,
    err.error_subcode !== undefined ? `subcode=${err.error_subcode}` : null,
    err.type ? `type=${err.type}` : null,
  ]
    .filter(Boolean)
    .join(', ') + ')';

  const details = [
    err.message,
    err.error_user_title ? `[${err.error_user_title}]` : null,
    err.error_user_msg,
    err.fbtrace_id ? `(fbtrace_id=${err.fbtrace_id})` : null,
  ]
    .filter(Boolean)
    .join(' — ');

  const error = new Error(`${parts}: ${details}`);
  error.metaCode = err.code;
  error.metaSubcode = err.error_subcode;
  error.isTransient = Boolean(err.is_transient || TRANSIENT_META_CODES.has(err.code) || res.status >= 500);
  error.isFatalAccountError = Boolean(
    FATAL_META_CODES.has(err.code) || err.error_subcode === 2207051 || err.error_subcode === 2207027
  );
  return error;
}

async function graphRequest(url, options = {}, { label = 'Instagram Graph API', retries = 2 } = {}) {
  let lastErr = null;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);

    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text.slice(0, 400) };
      }

      if (!res.ok || json.error) {
        const err = formatMetaError(label, res, json);
        if (err.isTransient && attempt <= retries) {
          const delayMs = 2500 * attempt;
          console.warn(`[instagramPublisher] ${err.message} — retrying in ${delayMs}ms (${attempt}/${retries})...`);
          await new Promise((r) => setTimeout(r, delayMs));
          lastErr = err;
          continue;
        }
        throw err;
      }

      return json;
    } catch (err) {
      lastErr = err;
      const isNetworkOrTimeout =
        err.name === 'AbortError' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.isTransient;
      if (isNetworkOrTimeout && attempt <= retries) {
        const delayMs = 2500 * attempt;
        console.warn(`[instagramPublisher] Transient error in ${label} (${err.message}); retrying in ${delayMs}ms...`);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr;
}

/**
 * Converts a local image to high-quality sRGB JPEG (Meta Graph API's officially
 * required format for Instagram image & carousel publishing) and uploads to Cloudinary.
 */
export async function uploadImageToCloudinary(imagePath) {
  configureCloudinary();

  const jpegBuffer = await sharp(imagePath)
    .flatten({ background: '#000000' })
    .jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toBuffer();

  const dataUri = `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`;

  const result = await cloudinary.uploader.upload(dataUri, {
    folder: config.cloudinaryFolder,
    resource_type: 'image',
    format: 'jpg',
    overwrite: false,
    timeout: 60_000,
  });

  if (!result?.secure_url) {
    throw new Error('Cloudinary image upload succeeded without returning secure_url.');
  }

  console.log(`[instagramPublisher] Uploaded JPEG to Cloudinary: ${result.secure_url}`);
  return {
    secureUrl: result.secure_url,
    publicId: result.public_id,
  };
}

/**
 * Uploads an MP4 Reel video to Cloudinary and returns its public HTTPS secure_url.
 */
export async function uploadVideoToCloudinary(videoPath) {
  configureCloudinary();

  const result = await cloudinary.uploader.upload(videoPath, {
    folder: `${config.cloudinaryFolder}/reels`,
    resource_type: 'video',
    format: 'mp4',
    overwrite: false,
    timeout: 120_000,
  });

  if (!result?.secure_url) {
    throw new Error('Cloudinary video upload succeeded without returning secure_url.');
  }

  console.log(`[instagramPublisher] Uploaded Reel MP4 to Cloudinary: ${result.secure_url}`);
  return {
    secureUrl: result.secure_url,
    publicId: result.public_id,
  };
}

// Preserve backwards-compatible export name
export const uploadToCloudinary = uploadImageToCloudinary;

async function waitForContainerReady(creationId, { maxAttempts = 16, intervalMs = 2500 } = {}) {
  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const statusUrl = `${baseUrl}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(
      config.igAccessToken
    )}`;
    const data = await graphRequest(statusUrl, {}, { label: `IG container status (${creationId})`, retries: 2 });

    const code = data.status_code;
    if (code === 'FINISHED' || code === 'PUBLISHED') {
      return;
    }
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Instagram media container ${creationId} failed (${code}): ${data.status || 'unknown error'}`);
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Instagram media container ${creationId} did not reach FINISHED state in time.`);
}

async function createMediaContainer(paramsObj, label = 'Instagram POST /media') {
  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;
  const params = new URLSearchParams({
    ...paramsObj,
    access_token: config.igAccessToken,
  });

  const data = await graphRequest(
    `${baseUrl}/${config.igUserId}/media`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    },
    { label, retries: 2 }
  );

  if (!data?.id) {
    throw new Error(`${label} returned no container id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

async function publishContainer(creationId) {
  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;
  const publishParams = new URLSearchParams({
    creation_id: creationId,
    access_token: config.igAccessToken,
  });

  const data = await graphRequest(
    `${baseUrl}/${config.igUserId}/media_publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: publishParams.toString(),
    },
    { label: 'Instagram POST /media_publish', retries: 2 }
  );

  if (!data?.id) {
    throw new Error(`Instagram POST /media_publish returned no media id: ${JSON.stringify(data)}`);
  }
  return data.id;
}

/**
 * Publishes a single JPEG image post to Instagram.
 */
export async function publishImageToInstagram({ imagePath, caption }) {
  requireEnv(['CLOUDINARY_URL', 'IG_USER_ID', 'IG_ACCESS_TOKEN']);

  const { secureUrl } = await uploadImageToCloudinary(imagePath);
  const creationId = await createMediaContainer({ image_url: secureUrl, caption }, 'Instagram POST /media (IMAGE)');
  console.log(`[instagramPublisher] Created IG image container: ${creationId}`);

  await waitForContainerReady(creationId);
  const mediaId = await publishContainer(creationId);

  console.log(`[instagramPublisher] Published IMAGE to Instagram! Media ID: ${mediaId}`);
  return { mediaId, creationId, imageUrl: secureUrl, format: 'image' };
}

/**
 * Publishes a multi-slide Carousel (2–10 JPEG slides) to Instagram.
 */
export async function publishCarouselToInstagram({ imagePaths, caption }) {
  requireEnv(['CLOUDINARY_URL', 'IG_USER_ID', 'IG_ACCESS_TOKEN']);

  if (!Array.isArray(imagePaths) || imagePaths.length < 2) {
    throw new Error('Carousel publishing requires at least 2 slide images.');
  }

  const uploadedUrls = [];
  const childIds = [];

  for (let i = 0; i < imagePaths.length; i++) {
    const { secureUrl } = await uploadImageToCloudinary(imagePaths[i]);
    uploadedUrls.push(secureUrl);

    const childId = await createMediaContainer(
      {
        image_url: secureUrl,
        is_carousel_item: 'true',
      },
      `Instagram POST /media (CAROUSEL child ${i + 1}/${imagePaths.length})`
    );
    childIds.push(childId);
    console.log(`[instagramPublisher] Created carousel child ${i + 1}/${imagePaths.length}: ${childId}`);
  }

  for (const childId of childIds) {
    await waitForContainerReady(childId);
  }

  const parentId = await createMediaContainer(
    {
      media_type: 'CAROUSEL',
      children: childIds.join(','),
      caption,
    },
    'Instagram POST /media (CAROUSEL parent)'
  );
  console.log(`[instagramPublisher] Created IG CAROUSEL container: ${parentId}`);

  await waitForContainerReady(parentId);
  const mediaId = await publishContainer(parentId);

  console.log(`[instagramPublisher] Published ${imagePaths.length}-slide CAROUSEL to Instagram! Media ID: ${mediaId}`);
  return { mediaId, creationId: parentId, imageUrls: uploadedUrls, format: 'carousel' };
}

/**
 * Publishes an MP4 Reel (9:16 1080x1920) with optional cover JPEG to Instagram.
 */
export async function publishReelToInstagram({ videoPath, coverImagePath, caption }) {
  requireEnv(['CLOUDINARY_URL', 'IG_USER_ID', 'IG_ACCESS_TOKEN']);

  const { secureUrl: videoUrl } = await uploadVideoToCloudinary(videoPath);

  const payload = {
    media_type: 'REELS',
    video_url: videoUrl,
    caption,
    share_to_feed: 'true',
  };

  let coverUrl = null;
  if (coverImagePath) {
    const coverUpload = await uploadImageToCloudinary(coverImagePath);
    coverUrl = coverUpload.secureUrl;
    payload.cover_url = coverUrl;
  }

  const creationId = await createMediaContainer(payload, 'Instagram POST /media (REELS)');
  console.log(`[instagramPublisher] Created IG REELS container: ${creationId}`);

  // Video processing takes longer on Meta's servers (wait up to ~2.5 min)
  await waitForContainerReady(creationId, { maxAttempts: 40, intervalMs: 4000 });
  const mediaId = await publishContainer(creationId);

  console.log(`[instagramPublisher] Published REEL to Instagram! Media ID: ${mediaId}`);
  return { mediaId, creationId, videoUrl, coverUrl, format: 'reel' };
}

/**
 * Builds a clean, debate-sparking first comment (English for en, Devanagari Hindi for hi).
 */
export function buildOpeningDebateComment(editorial = {}) {
  const custom = String(editorial?.opening_comment || '')
    .replace(/[—–]/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  if (custom.length >= 12) {
    return custom.slice(0, 240);
  }

  const question = String(editorial?.cta_question || '')
    .replace(/[—–]/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
  if (!question) return '';

  const isHindi = String(editorial?.language || 'en').toLowerCase() === 'hi';
  if (isHindi) {
    return `आपकी राय क्या है? ${question}\nYES या NO के साथ अपनी वजह नीचे कमेंट में लिखें। हर कमेंट पढ़ रहे हैं।`;
  }

  const isYesNo = /\bYES\s+or\s+NO\??$/i.test(question);
  const promptLine = isYesNo
    ? 'Drop YES or NO + your reason below. Reading every take.'
    : 'Drop your verdict below. Reading every reply.';
  return `Your take: ${question}\n${promptLine}`;
}

/**
 * Posts a non-fatal opening debate comment on a newly published IG media item via
 * POST /{ig-media-id}/comments (requires `instagram_manage_comments` scope).
 * Always catches permission/transient errors so publishing never fails.
 */
export async function postOpeningComment({ mediaId, message, delayMs = 3000 }) {
  if (!config.enableAutoComment || !mediaId || !message || !config.igAccessToken) {
    return { commentId: null, skipped: true };
  }

  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }

  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;
  const params = new URLSearchParams({
    message: String(message).slice(0, 1200),
    access_token: config.igAccessToken,
  });

  try {
    const data = await graphRequest(
      `${baseUrl}/${mediaId}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      },
      { label: `Instagram POST /${mediaId}/comments`, retries: 1 }
    );
    const commentId = data?.id || null;
    if (commentId) {
      console.log(`[instagramPublisher] Posted opening debate comment on ${mediaId} (commentId=${commentId}).`);
    }
    return { commentId, skipped: false };
  } catch (err) {
    const permHint =
      err.metaCode === 10 || err.metaCode === 200
        ? ' (add "instagram_manage_comments" permission to IG_ACCESS_TOKEN to enable)'
        : '';
    console.warn(`[instagramPublisher] Opening debate comment skipped (non-fatal): ${err.message}${permHint}`);
    return { commentId: null, skipped: true, error: err.message };
  }
}

/**
 * Unified Instagram publisher supporting 'carousel', 'reel', and 'image'.
 */
export async function publishToInstagram(payload) {
  const format = payload.format || (payload.videoPath ? 'reel' : payload.imagePaths ? 'carousel' : 'image');

  if (format === 'reel') {
    return publishReelToInstagram(payload);
  }
  if (format === 'carousel') {
    return publishCarouselToInstagram(payload);
  }
  return publishImageToInstagram(payload);
}
