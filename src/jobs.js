// Sequential job runner. Every file state is saved, so jobs survive restarts.
const fs = require('fs');
const path = require('path');
const { db, save } = require('./store');
const mega = require('./mega');
const uploader = require('./upload');
const { tmpDir, maxFileSize, accounts } = require('./config');

let busy = false;
let notify = async () => {};
const onUpdate = (fn) => { notify = fn; };

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

function summary(job) {
    const count = (s) => job.files.filter((f) => f.status === s).length;
    const done = count('done');
    const total = job.files.length;
    const filled = total ? Math.round(((total - count('pending')) / total) * 10) : 0;
    return `Job ${job.id} [${job.status}]\n${'█'.repeat(filled)}${'░'.repeat(10 - filled)}\n` +
        `Done ${done}/${total} | Failed ${count('failed')} | Skipped ${count('skipped')}` +
        (job.note ? `\n${job.note}` : '') + (job.live ? `\n${job.live}` : '');
}

async function runFile(job, item, files, session) {
    const source = files.find((f) => f.id === item.id);
    if (!source) throw new Error('File is no longer in the MEGA link');

    const stat = fs.statfsSync(tmpDir);
    if (stat.bavail * stat.bsize < item.size + 200 * 1048576) throw new Error('Not enough free disk space');

    const dest = path.join(tmpDir, `${job.id}_${item.id.replace(/\W/g, '_')}${path.extname(item.name)}`);
    let last = 0;
    const live = (label, done) => {
        if (Date.now() - last < 4000) return;
        const speed = done / Math.max(1, (Date.now() - began) / 1000);
        last = Date.now();
        job.live = `${label}: ${item.name}\n${mb(done)} / ${mb(item.size)} (${mb(speed)}/s)`;
        notify(job);
    };
    let began = Date.now();
    try {
        await mega.download(source.node, dest, (done) => live('Downloading', done));
        began = Date.now();
        await uploader.send(job.chat, dest, item.name, `${item.dir}${item.name}`.slice(0, 1024),
            (ratio) => live('Uploading', Number(ratio) * item.size));
    } finally {
        fs.rmSync(dest, { force: true });
    }
}

async function runJob(job) {
    let session = await mega.pickSession();
    let files = await mega.listFiles(job.url, session);
    let switches = 0;

    for (const item of job.files) {
        if (job.status !== 'running') return;
        if (item.status !== 'pending') continue;
        const key = `${job.chat}:${item.id}`;

        if (db.uploaded[key]) Object.assign(item, { status: 'skipped', error: 'Already uploaded' });
        else if (item.size > maxFileSize) Object.assign(item, { status: 'skipped', error: 'Over 2 GB' });

        let tries = 0;
        while (item.status === 'pending') {
            try {
                await runFile(job, item, files, session);
                item.status = 'done';
                db.uploaded[key] = Date.now();
            } catch (e) {
                if (mega.isQuotaError(e) && session && switches < accounts.length) {
                    switches++;
                    mega.markExhausted(session);
                    session = await mega.pickSession();
                    files = await mega.listFiles(job.url, session);
                } else if (mega.isQuotaError(e)) {
                    job.status = 'paused';
                    job.note = 'MEGA quota reached. Resume later.';
                    return;
                } else if (++tries >= 3) {
                    Object.assign(item, { status: 'failed', error: e.message });
                } else {
                    await new Promise((r) => setTimeout(r, tries * 5000));
                }
            }
        }
        save();
        await notify(job);
    }
    if (job.status === 'running') job.status = 'done';
}

async function pump() {
    if (busy) return;
    const job = Object.values(db.jobs).find((j) => j.status === 'queued');
    if (!job) return;
    busy = true;
    job.status = 'running';
    job.note = '';
    try {
        await runJob(job);
    } catch (e) {
        job.status = 'failed';
        job.note = e.message;
    }
    job.live = '';
    save();
    await notify(job);
    busy = false;
    setImmediate(pump);
}

// Jobs interrupted by a crash or restart go back into the queue.
function recover() {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const job of Object.values(db.jobs)) if (job.status === 'running') job.status = 'queued';
    save();
    pump();
}

module.exports = { pump, recover, summary, onUpdate };
