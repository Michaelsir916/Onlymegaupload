// JSON persistence with atomic writes, so a crash never leaves a half-written file.
const fs = require('fs');
const path = require('path');
const { dataDir } = require('./config');

fs.mkdirSync(dataDir, { recursive: true });
const file = path.join(dataDir, 'db.json');
const db = { jobs: {}, uploaded: {}, chat: '', ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) };

// Keep the newest entries only, so memory and disk use stay bounded.
function trim(object, limit, removable) {
    const keys = Object.keys(object).filter((k) => removable(object[k]));
    for (const k of keys.slice(0, Math.max(0, Object.keys(object).length - limit))) delete object[k];
}

function save() {
    trim(db.jobs, 20, (job) => ['done', 'cancelled', 'failed'].includes(job.status));
    trim(db.uploaded, 5000, () => true);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(db));
    fs.renameSync(`${file}.tmp`, file);
}

module.exports = { db, save };
