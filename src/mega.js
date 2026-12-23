const { File, Storage } = require('megajs');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const { accounts } = require('./config');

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

// First account that is not cooling down; null means anonymous access.
async function pickSession() {
    for (const account of accounts) {
        if ((cooldown.get(account.email) || 0) > Date.now()) continue;
        try {
            return { email: account.email, storage: await withTimeout(login(account), 40000, 'MEGA login') };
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
    let done = 0;
    let timer;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => source.destroy(new Error('Download stalled')), STALL_MS);
    };
    source.on('data', (chunk) => {
        done += chunk.length;
        arm();
        onProgress(done);
    });
    arm();
    try {
        await pipeline(source, fs.createWriteStream(dest));
        if (node.size && done !== node.size) throw new Error('Size mismatch, file is incomplete');
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { pickSession, markExhausted, listFiles, download, isQuotaError };
