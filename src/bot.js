const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const { db, save } = require('./store');
const mega = require('./mega');
const uploader = require('./upload');
const jobs = require('./jobs');

const bot = new Telegraf(config.botToken, { handlerTimeout: Infinity });
const drafts = new Map();

bot.use((ctx, next) => (config.admins.includes(ctx.from?.id) && ctx.chat?.type === 'private' ? next() : null));

const controls = (job) => {
    const b = (label, action) => Markup.button.callback(label, `${action}:${job.id}`);
    if (['running', 'queued'].includes(job.status)) return Markup.inlineKeyboard([b('Pause', 'pause'), b('Stop', 'stop')]);
    if (['paused', 'failed'].includes(job.status)) return Markup.inlineKeyboard([b('Resume', 'resume'), b('Stop', 'stop')]);
    if (job.status === 'done' && job.files.some((f) => f.status === 'failed')) {
        return Markup.inlineKeyboard([b('Retry failed', 'retry')]);
    }
    return Markup.inlineKeyboard([]);
};

jobs.onUpdate(async (job) => {
    try {
        await bot.telegram.editMessageText(job.adminId, job.messageId, undefined, jobs.summary(job), controls(job));
    } catch (e) {
        if (!/not modified/i.test(e.message)) console.error(e.message);
    }
});

bot.start((ctx) => ctx.reply('Send: <mega link> <target chat id or @channel>\nThe bot must be an admin in the target.\n/jobs shows recent jobs.'));

bot.command('jobs', async (ctx) => {
    const recent = Object.values(db.jobs).slice(-5);
    if (!recent.length) return ctx.reply('No jobs yet.');
    for (const job of recent) {
        const msg = await ctx.reply(jobs.summary(job), controls(job));
        job.messageId = msg.message_id;
    }
    save();
});

bot.hears(/(https:\/\/mega\.nz\/(?:file|folder)\/\S+)(?:\s+(\S+))?/, async (ctx) => {
    const [, url, target] = ctx.match;
    const wait = await ctx.reply('Reading the link...');
    try {
        const files = await mega.listFiles(url, await mega.pickSession());
        if (!files.length) throw new Error('No files found');
        const id = Date.now().toString(36);
        drafts.set(id, { url, chat: target || String(ctx.chat.id), files });
        const size = files.reduce((sum, f) => sum + f.size, 0);
        const n = (kind) => files.filter((f) => uploader.kindOf(f.name) === kind).length;
        await ctx.telegram.editMessageText(ctx.chat.id, wait.message_id, undefined,
            `${files.length} files, ${(size / 1073741824).toFixed(2)} GB\nVideos ${n('video')} | Photos ${n('photo')} | Other ${n('other')}`,
            Markup.inlineKeyboard([
                [Markup.button.callback('All', `go:${id}:all`), Markup.button.callback('Videos', `go:${id}:video`)],
                [Markup.button.callback('Photos', `go:${id}:photo`), Markup.button.callback('Cancel', `go:${id}:cancel`)]
            ]));
    } catch (e) {
        await ctx.telegram.editMessageText(ctx.chat.id, wait.message_id, undefined, `Could not read the link: ${e.message}`);
    }
});

bot.action(/^go:(\w+):(\w+)$/, async (ctx) => {
    const [, id, filter] = ctx.match;
    const draft = drafts.get(id);
    drafts.delete(id);
    await ctx.answerCbQuery();
    if (!draft || filter === 'cancel') return ctx.editMessageText('Cancelled.');
    const files = draft.files
        .filter((f) => filter === 'all' || uploader.kindOf(f.name) === filter)
        .map(({ id: fileId, name, dir, size }) => ({ id: fileId, name, dir, size, status: 'pending' }));
    if (!files.length) return ctx.editMessageText('No files of that type.');
    const job = { id, url: draft.url, chat: draft.chat, files, status: 'queued', adminId: ctx.chat.id, messageId: ctx.callbackQuery.message.message_id };
    db.jobs[id] = job;
    save();
    await ctx.editMessageText(jobs.summary(job), controls(job));
    jobs.pump();
});

bot.action(/^(pause|stop|resume|retry):(\w+)$/, async (ctx) => {
    const [, action, id] = ctx.match;
    const job = db.jobs[id];
    if (!job) return ctx.answerCbQuery('Job not found');
    if (action === 'retry') job.files.forEach((f) => { if (f.status === 'failed') f.status = 'pending'; });
    job.status = { pause: 'paused', stop: 'cancelled', resume: 'queued', retry: 'queued' }[action];
    save();
    await ctx.answerCbQuery(action === 'pause' || action === 'stop' ? 'Applies after the current file' : 'Queued');
    await ctx.editMessageText(jobs.summary(job), controls(job)).catch(() => {});
    jobs.pump();
});

bot.catch((e) => console.error('Bot error:', e.message));

(async () => {
    await uploader.start();
    bot.launch();
    jobs.recover();
    console.log('Mega uploader running');
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
