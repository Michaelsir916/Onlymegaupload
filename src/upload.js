// MTProto upload (up to 2 GB), with FloodWait handling.
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const path = require('path');
const { botToken, apiId, apiHash } = require('./config');

const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
const VIDEO = ['.mp4', '.m4v', '.mov', '.mkv', '.webm'];
const PHOTO = ['.jpg', '.jpeg', '.png', '.webp'];

const start = () => client.start({ botAuthToken: botToken });

const kindOf = (name) => {
    const ext = path.extname(name).toLowerCase();
    if (VIDEO.includes(ext)) return 'video';
    if (PHOTO.includes(ext)) return 'photo';
    return 'other';
};

async function send(chat, filePath, name, caption, onProgress) {
    const kind = kindOf(name);
    const peer = /^-?\d+$/.test(chat) ? Number(chat) : chat;
    for (let attempt = 1; ; attempt++) {
        try {
            return await client.sendFile(peer, {
                file: filePath,
                caption,
                supportsStreaming: kind === 'video',
                forceDocument: kind === 'other' || (kind === 'photo' && require('fs').statSync(filePath).size > 10 * 1024 * 1024),
                workers: 4,
                progressCallback: onProgress
            });
        } catch (e) {
            if (attempt >= 3) throw e;
            await new Promise((r) => setTimeout(r, ((e.seconds || 5 * attempt) + 1) * 1000));
        }
    }
}

module.exports = { start, send, kindOf };
