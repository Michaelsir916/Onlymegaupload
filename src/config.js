require('dotenv').config();
const path = require('path');

for (const key of ['BOT_TOKEN', 'API_ID', 'API_HASH', 'ADMIN_IDS']) {
    if (!process.env[key]) throw new Error(`Missing ${key} in .env`);
}

const accounts = (process.env.MEGA_ACCOUNTS || '').split(',').filter(Boolean).map((entry) => {
    const i = entry.indexOf(':');
    return { email: entry.slice(0, i).trim(), password: entry.slice(i + 1).trim() };
});

module.exports = {
    botToken: process.env.BOT_TOKEN,
    apiId: Number(process.env.API_ID),
    apiHash: process.env.API_HASH,
    admins: process.env.ADMIN_IDS.split(',').map((s) => Number(s.trim())),
    accounts,
    dataDir: path.join(__dirname, '..', 'data'),
    tmpDir: path.join(__dirname, '..', 'tmp'),
    maxFileSize: 2000 * 1024 * 1024
};
