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
let sendReport = async () => {};
const onReport = (fn) => { sendReport = fn; };
const timers = new Map();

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
        const hash = `${job.chat}:${await mega.download(source.node, dest, (done) => live('Downloading', done))}`;
        mega.addUsage(session, item.size);
        if (db.hashes[hash]) return false; // same content under another name
        began = Date.now();
        await uploader.send(job.chat, dest, item.name, job.caption === false ? '' : `${item.dir}${item.name}`.slice(0, 1024),
            (ratio) => live('Uploading', Number(ratio) * item.size));
        db.hashes[hash] = Date.now();
        return true;
    } finally {
        fs.rmSync(dest, { force: true });
    }
}

function pauseForQuota(job) {
    job.status = 'paused';
    job.resumeAt = Date.now() + mega.COOLDOWN_MS;
    job.note = `MEGA limit reached. Resumes automatically at ${new Date(job.resumeAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST.`;
    schedule(job);
}

// One timer per paused job; no polling.
function schedule(job) {
    clearTimeout(timers.get(job.id));
    timers.set(job.id, setTimeout(() => {
        if (job.status !== 'paused' || !job.resumeAt) return;
        job.status = 'queued';
        job.resumeAt = 0;
        save();
        pump();
    }, Math.max(0, job.resumeAt - Date.now())));
}

async function runJob(job) {
    let session = await mega.pickSession();
    if (!session && accounts.length) return pauseForQuota(job);
    let files = await mega.listFiles(job.url, session);
    const use = async (next) => {
        session = next;
        files = await mega.listFiles(job.url, session);
    };

    for (const item of job.files) {
        if (job.status !== 'running') return;
        if (item.status !== 'pending') continue;
        const key = `${job.chat}:${item.id}`;

        if (db.uploaded[key]) Object.assign(item, { status: 'skipped', error: 'Already uploaded' });
        else if (item.size > maxFileSize) Object.assign(item, { status: 'skipped', error: 'Over 2 GB' });
        // Switch before the limit is hit, not after.
        else if (session && !(await mega.hasRoom(session, item.size))) {
            const next = await mega.pickSession(item.size);
            if (!next) return pauseForQuota(job);
            await use(next);
        }

        let tries = 0;
        let switches = 0;
        while (item.status === 'pending') {
            try {
                const sent = await runFile(job, item, files, session);
                item.status = sent ? 'done' : 'skipped';
                if (!sent) item.error = 'Duplicate content';
                db.uploaded[key] = Date.now();
            } catch (e) {
                if (mega.isQuotaError(e)) {
                    mega.markExhausted(session);
                    const next = switches++ < accounts.length ? await mega.pickSession(item.size) : null;
                    if (!next) return pauseForQuota(job);
                    await use(next);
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

function report(job) {
    const of = (s) => job.files.filter((f) => f.status === s);
    const lines = [...of('failed'), ...of('skipped')].slice(0, 20).map((f) => `• ${f.name.slice(0, 60)}: ${String(f.error).slice(0, 80)}`);
    return `📄 Job ${job.id} finished\nSent ${of('done').length} | Failed ${of('failed').length} | Skipped ${of('skipped').length}\n${lines.join('\n')}`.slice(0, 4000);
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
    if (job.status === 'done') await sendReport(job, report(job));
    busy = false;
    setImmediate(pump);
}

// Jobs interrupted by a crash or restart go back into the queue.
function recover() {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const job of Object.values(db.jobs)) if (job.status === 'running') job.status = 'queued';
    for (const job of Object.values(db.jobs)) if (job.status === 'paused' && job.resumeAt) schedule(job);
    save();
    pump();
}

module.exports = { pump, recover, summary, onUpdate, onReport };
