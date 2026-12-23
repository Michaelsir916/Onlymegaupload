const { Telegraf, Markup } = require('telegraf');
const config = require('./config');
const { db, save } = require('./store');
const mega = require('./mega');
const uploader = require('./upload');
const jobs = require('./jobs');

const bot = new Telegraf(config.botToken);
const button = Markup.button.callback;
const menu = Markup.inlineKeyboard([[button('📋 Jobs', 'list'), button('📢 Set channel', 'channel')],
    [button('👤 MEGA accounts', 'accounts'), button('⚙️ Filters', 'filters')]]);
let draft = null;
let reading = false;
let asking = null; // 'channel' or 'account'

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

jobs.onReport(async (job, text) => {
    await bot.telegram.sendMessage(job.adminId, text).catch((e) => console.error(e.message));
});

bot.start((ctx) => ctx.reply(`Channel: ${db.chat || 'not set'}\nSet the channel, then paste a MEGA link.`, menu));

bot.action('channel', async (ctx) => {
    asking = 'channel';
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

const selected = () => draft.files.filter((f) => db.filters[uploader.kindOf(f.name)]);

function preview() {
    const files = selected();
    const size = files.reduce((sum, f) => sum + f.size, 0) / 1073741824;
    const count = (kind) => draft.files.filter((f) => uploader.kindOf(f.name) === kind).length;
    return `Videos ${count('video')} | Photos ${count('photo')} | Other ${count('other')}\n` +
        `Selected: ${files.length} files, ${size.toFixed(2)} GB\nTo: ${draft.chat}`;
}

const startKeyboard = () => Markup.inlineKeyboard([
    [button('▶️ Start', `go:${draft.id}:start`), button('✖️ Cancel', `go:${draft.id}:cancel`)],
    [button('👁 Preview', 'page:0'), button('⚙️ Filters', 'filters')]
]);

function filterKeyboard() {
    const toggle = (label, key) => button(`${db.filters[key] ? '✅' : '❌'} ${label}`, `toggle:${key}`);
    return Markup.inlineKeyboard([
        [toggle('Videos', 'video'), toggle('Photos', 'photo')],
        [toggle('Other files', 'other'), toggle('Caption', 'caption')],
        [button(`📶 Limit per account: ${db.limitGb} GB`, 'limit')],
        [button('⬅️ Back', 'back')]
    ]);
}

bot.action(/^page:(\d+)$/, async (ctx) => {
    if (!draft) return ctx.answerCbQuery('Expired. Paste the link again.');
    await ctx.answerCbQuery();
    const files = selected();
    const pages = Math.max(1, Math.ceil(files.length / 10));
    const page = Math.min(Number(ctx.match[1]), pages - 1);
    const lines = files.slice(page * 10, page * 10 + 10)
        .map((f, i) => `${page * 10 + i + 1}. ${f.name.slice(0, 50)} (${(f.size / 1048576).toFixed(1)} MB)`);
    const nav = [];
    if (page > 0) nav.push(button('◀️', `page:${page - 1}`));
    if (page < pages - 1) nav.push(button('▶️', `page:${page + 1}`));
    await edit(ctx, `Page ${page + 1}/${pages}\n${lines.join('\n') || 'Nothing selected.'}`, Markup.inlineKeyboard([nav, [button('⬅️ Back', 'back')]]));
});

bot.action('filters', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, 'Filters (saved for new jobs):', filterKeyboard());
});

bot.action(/^toggle:(video|photo|other|caption)$/, async (ctx) => {
    const key = ctx.match[1];
    db.filters[key] = !db.filters[key];
    save();
    await ctx.answerCbQuery();
    await edit(ctx, 'Filters (saved for new jobs):', filterKeyboard());
});

bot.action('limit', async (ctx) => {
    const choices = [1, 2, 5, 10, 20, 50];
    db.limitGb = choices[(choices.indexOf(db.limitGb) + 1) % choices.length];
    save();
    await ctx.answerCbQuery();
    await edit(ctx, 'Filters (saved for new jobs):', filterKeyboard());
});

bot.action('back', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, draft ? preview() : 'Paste a MEGA link.', draft ? startKeyboard() : menu);
});

const usageLines = () => config.accounts.map(({ email }) => {
    const entry = db.usage[email];
    const bytes = entry && Date.now() - entry.since < mega.COOLDOWN_MS ? entry.bytes : 0;
    return `${email}: ${(bytes / 1073741824).toFixed(2)} / ${db.limitGb} GB`;
}).join('\n');

const accountView = () => [
    config.accounts.length ? `Used by this bot in the last 6 h (estimate):\n${usageLines()}\nTap an account below to remove it.` : 'No accounts. Links are read anonymously.',
    Markup.inlineKeyboard([
        ...db.accounts.map((a, i) => [button(`🗑 ${a.email}`, `remove:${i}`)]),
        [button('➕ Add account', 'add'), button('⬅️ Back', 'back')]
    ])
];

bot.action('accounts', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, ...accountView());
});

bot.action('add', async (ctx) => {
    asking = 'account';
    await ctx.answerCbQuery();
    await ctx.reply('Send email:password. The message is deleted after reading.');
});

bot.action(/^remove:(\d+)$/, async (ctx) => {
    const account = db.accounts[ctx.match[1]];
    if (account) mega.removeAccount(account.email);
    await ctx.answerCbQuery(account ? 'Removed' : 'Not found');
    await edit(ctx, ...accountView());
});

async function readLink(ctx, url) {
    const wait = await ctx.reply('Reading the link...');
    const show = (text, keyboard) => ctx.telegram.editMessageText(ctx.chat.id, wait.message_id, undefined, text, keyboard);
    try {
        const files = await mega.listFiles(url, await mega.pickSession());
        if (!files.length) throw new Error('No files found');
        draft = { id: Date.now().toString(36), url, chat: db.chat, files };
        await show(preview(), startKeyboard());
    } catch (e) {
        await show(`Could not read the link: ${e.message}\nPaste the link again to retry.`, menu);
    }
}

bot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    if (asking === 'account') {
        asking = null;
        await ctx.deleteMessage().catch(() => {}); // remove the password from the chat
        const [, email, password] = text.match(/^([^\s:]+@[^\s:]+):(.+)$/) || [];
        if (!email) return ctx.reply('Invalid. Press Add and send email:password.', menu);
        // Not awaited: login can take a while.
        mega.addAccount({ email, password })
            .then(() => ctx.reply(`Added ${email}`, menu))
            .catch((e) => ctx.reply(`Login failed: ${e.message}`, menu))
            .catch((e) => console.error(e.message));
        return;
    }
    if (asking === 'channel') {
        if (!/^(-100\d+|@\w{4,})$/.test(text)) return ctx.reply('Invalid. Send -100... or @username.');
        asking = null;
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
    const [, id, choice] = ctx.match;
    if (draft?.id !== id) return ctx.answerCbQuery('Expired. Paste the link again.');
    const { url, chat } = draft;
    const chosen = selected();
    if (choice === 'start' && !chosen.length) return ctx.answerCbQuery('Nothing selected. Check Filters.');
    draft = null;
    await ctx.answerCbQuery();
    if (choice === 'cancel') return edit(ctx, 'Cancelled.', menu);
    const files = chosen
        .map(({ id: fileId, name, dir, size }) => ({ id: fileId, name, dir, size, status: 'pending' }));
    const job = { id, url, chat, files, caption: db.filters.caption, status: 'queued', adminId: ctx.chat.id, messageId: ctx.callbackQuery.message.message_id };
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
        job.resumeAt = 0; // a manual choice cancels the automatic resume
        job.note = '';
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
