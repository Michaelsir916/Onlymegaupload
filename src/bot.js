const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const { db, save } = require('./store');
const mega = require('./mega');
const uploader = require('./upload');
const jobs = require('./jobs');

const bot = new Telegraf(config.botToken);
const button = Markup.button.callback;
const menu = Markup.inlineKeyboard([[button('📋 Jobs', 'list'), button('📢 Set channel', 'channel')]]);
let draft = null;
let reading = false;
let askingChannel = false;

bot.use((ctx, next) => (config.admins.includes(ctx.from?.id) && ctx.chat?.type === 'private' ? next() : null));

function controls(job) {
    const b = (label, action) => button(label, `${action}:${job.id}`);
    const row = [];
    if (['running', 'queued'].includes(job.status)) row.push(b('⏸ Pause', 'pause'), b('⏹ Stop', 'stop'));
    if (['paused', 'failed'].includes(job.status)) row.push(b('▶️ Resume', 'resume'), b('⏹ Stop', 'stop'));
    if (job.status !== 'running' && job.files.some((f) => f.status === 'failed')) row.push(b('🔁 Retry failed', 'retry'));
    return Markup.inlineKeyboard([row, [b('🔄 Refresh', 'show'), button('📋 Jobs', 'list')]]);
}

const edit = (ctx, text, keyboard) => ctx.editMessageText(text, keyboard).catch((e) => {
    if (!/not modified/i.test(e.message)) throw e;
});

jobs.onUpdate(async (job) => {
    try {
        await bot.telegram.editMessageText(job.adminId, job.messageId, undefined, jobs.summary(job), controls(job));
    } catch (e) {
        if (!/not modified/i.test(e.message)) console.error(e.message);
    }
});

bot.start((ctx) => ctx.reply(`Channel: ${db.chat || 'not set'}\nSet the channel, then paste a MEGA link.`, menu));

bot.action('channel', async (ctx) => {
    askingChannel = true;
    await ctx.answerCbQuery();
    await ctx.reply('Send the channel ID (-100...) or @username. The bot must be an admin there.');
});

bot.action('list', async (ctx) => {
    await ctx.answerCbQuery();
    const rows = Object.values(db.jobs).slice(-8).reverse().map((job) => {
        const done = job.files.filter((f) => f.status === 'done').length;
        return [button(`${job.id} | ${job.status} | ${done}/${job.files.length}`, `show:${job.id}`)];
    });
    await edit(ctx, rows.length ? 'Recent jobs:' : 'No jobs yet.', Markup.inlineKeyboard([...rows, [button('📢 Set channel', 'channel')]]));
});

async function readLink(ctx, url) {
    const wait = await ctx.reply('Reading the link...');
    const show = (text, keyboard) => ctx.telegram.editMessageText(ctx.chat.id, wait.message_id, undefined, text, keyboard);
    try {
        const files = await mega.listFiles(url, await mega.pickSession());
        if (!files.length) throw new Error('No files found');
        draft = { id: Date.now().toString(36), url, chat: db.chat, files };
        const n = (kind) => files.filter((f) => uploader.kindOf(f.name) === kind).length;
        const size = files.reduce((sum, f) => sum + f.size, 0) / 1073741824;
        const go = (label, filter) => button(label, `go:${draft.id}:${filter}`);
        await show(`${files.length} files, ${size.toFixed(2)} GB\nTo: ${draft.chat}`, Markup.inlineKeyboard([
            [go(`All (${files.length})`, 'all'), go(`Videos (${n('video')})`, 'video')],
            [go(`Photos (${n('photo')})`, 'photo'), go('✖️ Cancel', 'cancel')]
        ]));
    } catch (e) {
        await show(`Could not read the link: ${e.message}\nPaste the link again to retry.`, menu);
    }
}

bot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    if (askingChannel) {
        if (!/^(-100\d+|@\w{4,})$/.test(text)) return ctx.reply('Invalid. Send -100... or @username.');
        askingChannel = false;
        db.chat = text;
        save();
        return ctx.reply(`Channel saved: ${text}\nNow paste a MEGA link.`, menu);
    }
    const url = text.match(/https:\/\/mega\.nz\/(?:file|folder)\/\S+/)?.[0];
    if (!url) return ctx.reply('Paste a MEGA link.', menu);
    if (!db.chat) return ctx.reply('Set a channel first.', menu);
    if (reading) return ctx.reply('Still reading the previous link.');
    reading = true;
    // Not awaited: buttons must keep responding while MEGA is slow.
    readLink(ctx, url).catch((e) => console.error(e.message)).finally(() => { reading = false; });
});

bot.action(/^go:(\w+):(\w+)$/, async (ctx) => {
    const [, id, filter] = ctx.match;
    if (draft?.id !== id) return ctx.answerCbQuery('Expired. Paste the link again.');
    const { url, chat, files: all } = draft;
    draft = null;
    await ctx.answerCbQuery();
    if (filter === 'cancel') return edit(ctx, 'Cancelled.', menu);
    const files = all
        .filter((f) => filter === 'all' || uploader.kindOf(f.name) === filter)
        .map(({ id: fileId, name, dir, size }) => ({ id: fileId, name, dir, size, status: 'pending' }));
    if (!files.length) return edit(ctx, 'No files of that type.', menu);
    const job = { id, url, chat, files, status: 'queued', adminId: ctx.chat.id, messageId: ctx.callbackQuery.message.message_id };
    db.jobs[id] = job;
    save();
    await edit(ctx, jobs.summary(job), controls(job));
    jobs.pump();
});

const transitions = {
    pause: { from: ['running', 'queued'], to: 'paused' },
    stop: { from: ['running', 'queued', 'paused', 'failed'], to: 'cancelled' },
    resume: { from: ['paused', 'failed'], to: 'queued' },
    retry: { from: ['done', 'paused', 'failed', 'cancelled'], to: 'queued' }
};

bot.action(/^(show|pause|stop|resume|retry):(\w+)$/, async (ctx) => {
    const [, action, id] = ctx.match;
    const job = db.jobs[id];
    if (!job) return ctx.answerCbQuery('Job not found');
    const change = transitions[action];
    if (change) {
        if (!change.from.includes(job.status)) return ctx.answerCbQuery(`Job is ${job.status}`);
        if (action === 'retry') job.files.forEach((f) => { if (f.status === 'failed') f.status = 'pending'; });
        job.status = change.to;
    }
    job.messageId = ctx.callbackQuery.message.message_id;
    save();
    await ctx.answerCbQuery(action === 'pause' || action === 'stop' ? 'Applies after the current file' : undefined);
    await edit(ctx, jobs.summary(job), controls(job));
    jobs.pump();
});

bot.catch((e) => console.error('Bot error:', e.message));
process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message || e));

(async () => {
    await uploader.start();
    bot.launch({ allowedUpdates: ['message', 'callback_query'] }).catch((e) => {
        console.error(e.message);
        process.exit(1);
    });
    jobs.recover();
    console.log('Mega uploader running');
})().catch((e) => {
    console.error(e.message);
    process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
        bot.stop(signal);
        save();
        process.exit(0);
    });
}
