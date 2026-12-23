const { File, Storage } = require('megajs');
const fs = require('fs');
const { createHash } = require('crypto');
const { pipeline } = require('stream/promises');
const { accounts } = require('./config');

const { db, save } = require('./store');

// Accounts added through the bot sit next to the ones from .env.
for (const saved of db.accounts) if (!accounts.some((a) => a.email === saved.email)) accounts.push(saved);

const sessions = new Map();
const cooldown = new Map();
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const STALL_MS = 90 * 1000;

const withTimeout = (promise, ms, label) => {
    let timer;
    const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

const isQuotaError = (e) => /quota|bandwidth|rate ?limit|too many|etempunavail|-17\b/i.test(String(e && e.message));

function login(account) {
    if (!sessions.has(account.email)) {
        const ready = new Storage({ ...account, keepalive: false }).ready;
        ready.catch(() => sessions.delete(account.email));
        sessions.set(account.email, ready);
    }
    return sessions.get(account.email);
}

const MARGIN = 100 * 1048576;

// Bytes this bot has downloaded with an account in the current window.
function usage(email) {
    const entry = db.usage[email];
    if (entry && Date.now() - entry.since < COOLDOWN_MS) return entry;
    return (db.usage[email] = { since: Date.now(), bytes: 0 });
}

// Uses MEGA's transfer figures when it reports them, else the estimate from the set limit.
// An unused account is always allowed, so a file larger than the limit cannot block forever.
async function hasRoom(session, need) {
    const info = await withTimeout(session.storage.getAccountInfo(), 20000, 'Quota check').catch(() => null);
    if (info?.downloadBandwidthTotal > 0) {
        return info.downloadBandwidthTotal - info.downloadBandwidthUsed >= need + MARGIN;
    }
    const { bytes } = usage(session.email);
    return bytes === 0 || bytes + need + MARGIN <= db.limitGb * 1073741824;
}

function addUsage(session, bytes) {
    if (session) usage(session.email).bytes += bytes;
}

// First account with room for `need` bytes; null means none.
async function pickSession(need = 0) {
    for (const account of accounts) {
        if ((cooldown.get(account.email) || 0) > Date.now()) continue;
        try {
            const session = { email: account.email, storage: await withTimeout(login(account), 40000, 'MEGA login') };
            if (await hasRoom(session, need)) return session;
        } catch (e) {
            sessions.delete(account.email);
            console.error(`Login failed for ${account.email}: ${e.message}`);
            cooldown.set(account.email, Date.now() + COOLDOWN_MS);
        }
    }
    return null;
}

const markExhausted = (session) => session && cooldown.set(session.email, Date.now() + COOLDOWN_MS);

// Load a file or folder link and flatten it into a list, including subfolders.
async function listFiles(url, session) {
    const root = File.fromURL(url);
    if (session) root.api = session.storage.api;
    console.log(`Loading link (${session ? session.email : 'anonymous'})`);
    await withTimeout(root.loadAttributes(), 60000, 'Loading the MEGA link');
    const out = [];
    const walk = (node, dir) => {
        if (node.directory) {
            for (const child of node.children || []) {
                walk(child, node === root ? dir : `${dir}${node.name}/`);
            }
            return;
        }
        if (session) node.api = session.storage.api;
        const id = Array.isArray(node.downloadId) ? node.downloadId[1] : node.nodeId || node.downloadId;
        out.push({ id: String(id || `${node.name}:${node.size}`), name: node.name || 'file', dir, size: node.size || 0, node });
    };
    walk(root, '');
    return out;
}

// Stream to disk. Aborts only when no data arrives for STALL_MS, so big files are not cut off.
async function download(node, dest, onProgress) {
    const source = node.download();
    const hash = createHash('sha256');
    let done = 0;
    let timer;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => source.destroy(new Error('Download stalled')), STALL_MS);
    };
    source.on('data', (chunk) => {
        done += chunk.length;
        hash.update(chunk);
        arm();
        onProgress(done);
    });
    arm();
    try {
        await pipeline(source, fs.createWriteStream(dest));
        if (node.size && done !== node.size) throw new Error('Size mismatch, file is incomplete');
        return hash.digest('hex');
    } finally {
        clearTimeout(timer);
    }
}

// Saved only if the login works.
async function addAccount(account) {
    sessions.delete(account.email);
    cooldown.delete(account.email);
    await withTimeout(login(account), 40000, 'MEGA login');
    for (const list of [accounts, db.accounts]) {
        const i = list.findIndex((a) => a.email === account.email);
        if (i < 0) list.push(account);
        else list[i] = account;
    }
    save();
}

function removeAccount(email) {
    for (const list of [accounts, db.accounts]) {
        const i = list.findIndex((a) => a.email === email);
        if (i >= 0) list.splice(i, 1);
    }
    sessions.delete(email);
    save();
}

module.exports = { hasRoom, addUsage, MARGIN, COOLDOWN_MS, addAccount, removeAccount, pickSession, markExhausted, listFiles, download, isQuotaError };
