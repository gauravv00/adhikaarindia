import { v2 as cloudinary } from 'cloudinary';
import { config, requireEnv } from './config.js';

function configureCloudinary() {
  requireEnv(['CLOUDINARY_URL']);
  // Parse CLOUDINARY_URL explicitly because ESM imports hoist before dotenv.config() runs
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
}

/**
 * Uploads a local PNG image to Cloudinary and returns its public HTTPS secure_url.
 */
export async function uploadToCloudinary(imagePath) {
  configureCloudinary();

  const result = await cloudinary.uploader.upload(imagePath, {
    folder: config.cloudinaryFolder,
    resource_type: 'image',
    format: 'png',
    overwrite: false,
  });

  if (!result?.secure_url) {
    throw new Error('Cloudinary upload succeeded without returning secure_url.');
  }

  console.log(`[instagramPublisher] Uploaded to Cloudinary: ${result.secure_url}`);
  return {
    secureUrl: result.secure_url,
    publicId: result.public_id,
  };
}

async function waitForContainerReady(creationId) {
  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;
  const maxAttempts = 12;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const statusUrl = `${baseUrl}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(
      config.igAccessToken
    )}`;
    const res = await fetch(statusUrl);
    const data = await res.json();

    if (!res.ok || data.error) {
      throw new Error(`Instagram status check failed: ${data.error?.message || res.statusText}`);
    }

    const code = data.status_code;
    if (code === 'FINISHED' || code === 'PUBLISHED') {
      return;
    }
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Instagram media container failed with status ${code}: ${data.status || 'unknown error'}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 2500));
  }

  throw new Error(`Instagram media container ${creationId} did not reach FINISHED state in time.`);
}

/**
 * Uploads the rendered PNG to Cloudinary and publishes it to Instagram
 * via the official Meta Instagram Graph API (POST /media -> POST /media_publish).
 */
export async function publishToInstagram({ imagePath, caption }) {
  requireEnv(['CLOUDINARY_URL', 'IG_USER_ID', 'IG_ACCESS_TOKEN']);

  const { secureUrl } = await uploadToCloudinary(imagePath);

  const baseUrl = `https://graph.facebook.com/${config.igGraphVersion}`;

  // Step 1: Create media container (POST /{ig-user-id}/media)
  const createParams = new URLSearchParams({
    image_url: secureUrl,
    caption,
    access_token: config.igAccessToken,
  });

  const createRes = await fetch(`${baseUrl}/${config.igUserId}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: createParams.toString(),
  });
  const createJson = await createRes.json();

  if (!createRes.ok || createJson.error || !createJson.id) {
    throw new Error(
      `Instagram POST /media failed: ${createJson.error?.message || JSON.stringify(createJson)}`
    );
  }

  const creationId = createJson.id;
  console.log(`[instagramPublisher] Created IG media container: ${creationId}`);

  // Wait until Meta finishes fetching & processing the Cloudinary image
  await waitForContainerReady(creationId);

  // Step 2: Publish media container (POST /{ig-user-id}/media_publish)
  const publishParams = new URLSearchParams({
    creation_id: creationId,
    access_token: config.igAccessToken,
  });

  const publishRes = await fetch(`${baseUrl}/${config.igUserId}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: publishParams.toString(),
  });
  const publishJson = await publishRes.json();

  if (!publishRes.ok || publishJson.error || !publishJson.id) {
    throw new Error(
      `Instagram POST /media_publish failed: ${publishJson.error?.message || JSON.stringify(publishJson)}`
    );
  }

  console.log(`[instagramPublisher] Published to Instagram! Media ID: ${publishJson.id}`);
  return {
    mediaId: publishJson.id,
    creationId,
    imageUrl: secureUrl,
  };
}
