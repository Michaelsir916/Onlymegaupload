// JSON persistence with atomic writes, so a crash never leaves a half-written file.
const fs = require('fs');
const path = require('path');
const { dataDir } = require('./config');

fs.mkdirSync(dataDir, { recursive: true });
const file = path.join(dataDir, 'db.json');
const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { jobs: {}, uploaded: {} };

function save() {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(db));
    fs.renameSync(`${file}.tmp`, file);
}

module.exports = { db, save };
