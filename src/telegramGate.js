import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, requireEnv } from './config.js';

function apiUrl(method) {
  return `https://api.telegram.org/bot${config.telegramBotToken}/${method}`;
}

async function telegramJson(method, body) {
  const res = await fetch(apiUrl(method), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram ${method} failed: ${json.description || res.statusText}`);
  }
  return json.result;
}

async function drainPendingUpdates() {
  try {
    const res = await fetch(apiUrl('getUpdates') + '?timeout=0&limit=100');
    const json = await res.json();
    if (json.ok && Array.isArray(json.result) && json.result.length > 0) {
      const lastId = json.result[json.result.length - 1].update_id;
      return lastId + 1;
    }
  } catch {
    // Non-fatal: start polling from offset 0
  }
  return 0;
}

/**
 * Sends the rendered post (MP4 video via sendVideo for Reels, or PNG via sendPhoto for Image/Carousel)
 * and caption to Telegram with inline buttons:
 *   [✅ Approve & Post]  [⏭️ Skip]
 * Waits via long polling for the user's decision.
 */
export async function requestTelegramApproval({
  imagePath,
  videoPath = null,
  editorial,
  article,
  headerNotice = '',
  timeoutMs = config.telegramApprovalTimeoutMs,
}) {
  requireEnv(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']);

  const token = crypto.randomBytes(6).toString('hex');
  const approveData = `approve:${token}`;
  const skipData = `skip:${token}`;

  const offsetStart = await drainPendingUpdates();

  const previewText = [
    ...(headerNotice ? [headerNotice, ''] : []),
    `[${editorial.category_tag}]`,
    editorial.headline,
    editorial.subheadline,
    '',
    editorial.instagram_caption,
    '',
    `Link: ${article.link}`,
  ].join('\n');

  // Telegram photo/video captions have a 1024-character limit
  const mediaCaption =
    previewText.length <= 1020
      ? previewText
      : previewText.slice(0, 1000) + '\n... (full caption below)';

  const replyMarkupJson = JSON.stringify({
    inline_keyboard: [
      [
        { text: '✅ Approve & Post', callback_data: approveData },
        { text: '⏭️ Skip', callback_data: skipData },
      ],
    ],
  });

  // Use sendVideo for Reels (up to Telegram's 50MB Bot API limit) so editor hears voiceover & sees cuts
  let useVideo = false;
  let videoBytes = null;
  if (videoPath) {
    try {
      const stat = await fs.stat(videoPath);
      if (stat.size > 0 && stat.size <= 49 * 1024 * 1024) {
        videoBytes = await fs.readFile(videoPath);
        useVideo = true;
      }
    } catch {
      useVideo = false;
    }
  }

  let sendJson;
  if (useVideo && videoBytes) {
    const form = new FormData();
    form.append('chat_id', config.telegramChatId);
    form.append('video', new Blob([videoBytes], { type: 'video/mp4' }), path.basename(videoPath));
    form.append('supports_streaming', 'true');
    form.append('width', '1080');
    form.append('height', '1920');
    form.append('caption', mediaCaption);
    form.append('reply_markup', replyMarkupJson);

    const sendRes = await fetch(apiUrl('sendVideo'), {
      method: 'POST',
      body: form,
    });
    sendJson = await sendRes.json();
    if (!sendRes.ok || !sendJson.ok) {
      throw new Error(`Telegram sendVideo failed: ${sendJson.description || sendRes.statusText}`);
    }
  } else {
    const imageBytes = await fs.readFile(imagePath);
    const form = new FormData();
    form.append('chat_id', config.telegramChatId);
    form.append('photo', new Blob([imageBytes], { type: 'image/png' }), path.basename(imagePath));
    form.append('caption', mediaCaption);
    form.append('reply_markup', replyMarkupJson);

    const sendRes = await fetch(apiUrl('sendPhoto'), {
      method: 'POST',
      body: form,
    });
    sendJson = await sendRes.json();
    if (!sendRes.ok || !sendJson.ok) {
      throw new Error(`Telegram sendPhoto failed: ${sendJson.description || sendRes.statusText}`);
    }
  }

  const sentMessage = sendJson.result;
  const messageId = sentMessage.message_id;

  if (previewText.length > 1020) {
    await telegramJson('sendMessage', {
      chat_id: config.telegramChatId,
      text: `Full Instagram Caption:\n\n${editorial.instagram_caption}`,
      reply_to_message_id: messageId,
    });
  }

  console.log(
    `[telegramGate] Sent ${useVideo ? 'VIDEO' : 'PHOTO'} preview (message_id=${messageId}) to chat ${config.telegramChatId}. Waiting for Approve & Post / Skip...`
  );

  let offset = offsetStart;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remainingSec = Math.max(1, Math.min(25, Math.ceil((deadline - Date.now()) / 1000)));
    const pollUrl = `${apiUrl('getUpdates')}?timeout=${remainingSec}&offset=${offset}&allowed_updates=${encodeURIComponent(
      JSON.stringify(['callback_query'])
    )}`;

    const pollRes = await fetch(pollUrl);
    const pollJson = await pollRes.json();

    if (!pollRes.ok || !pollJson.ok) {
      throw new Error(`Telegram getUpdates failed: ${pollJson.description || pollRes.statusText}`);
    }

    for (const update of pollJson.result || []) {
      offset = update.update_id + 1;
      const cb = update.callback_query;
      if (!cb || !cb.data) continue;

      if (cb.data !== approveData && cb.data !== skipData) continue;

      const approved = cb.data === approveData;

      await telegramJson('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: approved ? 'Approved! Publishing to Instagram...' : 'Story skipped.',
      });

      // Remove inline buttons immediately to prevent double-clicks
      await telegramJson('editMessageReplyMarkup', {
        chat_id: config.telegramChatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});

      const notifyResult = async (statusText) => {
        await telegramJson('sendMessage', {
          chat_id: config.telegramChatId,
          text: statusText,
          reply_to_message_id: messageId,
        }).catch(() => {});
      };

      return { approved, messageId, notifyResult };
    }
  }

  await telegramJson('editMessageReplyMarkup', {
    chat_id: config.telegramChatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
  }).catch(() => {});

  throw new Error('Telegram approval timed out with no response.');
}
