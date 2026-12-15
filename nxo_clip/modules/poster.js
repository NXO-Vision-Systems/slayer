/**
 * JAY — the poster. Puts clips on TikTok the way you would: tiktok.com's own upload page, in a real
 * Chrome, at a human pace. No TikTok API (that needs TikTok's approval) and no AI: a fixed script
 * of clicks, so it costs nothing.
 *
 * His Chrome is Google Chrome Beta (a separate app from your Chrome), one profile per TikTok account,
 * signed in once by you and remembered:
 *   ~/.local/share/slayer/jay/<account id>/
 * Only one runs at a time, driven over Chrome's debugging port.
 *
 * The queue, kept next to the clips:
 *   .slayer-posts.json  { items: [{ id, account, file, caption, status, by, addedAt, postedAt?, error? }],
 *                         accounts: { <account id>: { auto, gap, perDay, nextAt, blocked, who } } }
 *   status: queued → posting → posted | failed. blocked: TikTok wants you (a sign-in or a check);
 *   that account waits until you fix it and hit Try again. who: the last sign-in check.
 * He never solves a check or signs in for you, never posts to an account other than the one it's
 * for, and never posts a caption that came out wrong.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const CHROME_APP = '/Applications/Google Chrome Beta.app';
const PORT = 9334; // Flo (the Automation app) uses 9333
const PROFILES = path.join(os.homedir(), '.local', 'share', 'slayer', 'jay');
const SHOTS = path.join(os.homedir(), 'Library', 'Logs', 'Slayer');
const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload?from=webapp';
const DEFAULTS = { auto: false, gap: 90, perDay: 4 }; // minutes between posts, posts a day
const JITTER_MIN = 20; // up to this many extra minutes between posts, so it isn't clockwork

const wait = ms => new Promise(r => setTimeout(r, ms));
const human = (lo = 700, hi = 2200) => wait(lo + Math.random() * (hi - lo));
const today = () => new Date().toLocaleDateString('en-CA');
const flat = t => String(t).replace(/\s+/g, '').toLowerCase();

class NeedsYou extends Error { }

/** handleOf(account id) → the TikTok @handle that account is for (so he can't post to the wrong one). */
function createPoster({ dir, handleOf = () => null, onNews = () => { } }) {
    const FILE = path.join(dir, '.slayer-posts.json');
    let browser = null;
    let profileOf = null; // the account whose profile is open on PORT
    let busy = null;      // { account, id, step }

    // ─── the queue ───
    function read() {
        let s = {};
        try { s = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { }
        return { items: Array.isArray(s.items) ? s.items : [], accounts: s.accounts || {} };
    }
    const settingsOf = (s, account) => ({ ...DEFAULTS, ...s.accounts[account] });
    function change(fn) {
        const s = read();
        const out = fn(s);
        fs.writeFileSync(FILE, JSON.stringify(s, null, 2));
        return out;
    }
    const setAccount = (account, patch) => change(s => { s.accounts[account] = { ...s.accounts[account], ...patch }; });

    function add(account, file, caption, by = 'you') {
        return change(s => {
            const have = s.items.find(i => i.account === account && i.file === file && i.status !== 'failed');
            if (have) return have;
            const item = { id: crypto.randomBytes(4).toString('hex'), account, file, caption: String(caption).trim().slice(0, 2000), status: 'queued', by, addedAt: Date.now() };
            s.items = [...s.items.filter(i => !(i.account === account && i.file === file)), item];
            return item;
        });
    }
    const edit = (id, caption) => change(s => {
        const item = s.items.find(i => i.id === id);
        if (!item || item.status !== 'queued') throw new Error('Only a clip still waiting in line can change.');
        item.caption = String(caption).trim().slice(0, 2000);
    });
    const remove = id => change(s => {
        if (busy?.id === id) throw new Error('Jay is posting that one right now.');
        s.items = s.items.filter(i => i.id !== id);
    });
    const retry = id => change(s => {
        const item = s.items.find(i => i.id === id);
        if (item?.status === 'failed') Object.assign(item, { status: 'queued', error: undefined, shot: undefined });
        if (item) delete s.accounts[item.account]?.blocked;
    });
    const unblock = account => change(s => { if (s.accounts[account]) delete s.accounts[account].blocked; });
    const setSettings = (account, { auto, gap, perDay }) => change(s => {
        const now = settingsOf(s, account);
        s.accounts[account] = {
            ...s.accounts[account],
            auto: auto === undefined ? now.auto : !!auto,
            gap: gap === undefined ? now.gap : Math.min(600, Math.max(30, Math.round(gap))),
            perDay: perDay === undefined ? now.perDay : Math.min(10, Math.max(1, Math.round(perDay))),
        };
    });

    function state(account) {
        const s = read();
        const set = settingsOf(s, account);
        const items = s.items.filter(i => i.account === account);
        const postedToday = items.filter(i => i.status === 'posted' && new Date(i.postedAt).toLocaleDateString('en-CA') === today()).length;
        return {
            settings: { auto: set.auto, gap: set.gap, perDay: set.perDay },
            who: set.who || null,
            blocked: set.blocked || null,
            nextAt: set.nextAt || null,
            postedToday,
            busy: busy?.account === account ? { id: busy.id, step: busy.step } : null,
            items: items.sort((a, b) => (b.postedAt || b.addedAt) - (a.postedAt || a.addedAt)).slice(0, 60),
        };
    }

    // ─── his Chrome ───
    const profileDir = account => path.join(PROFILES, account.replace(/[^\w-]/g, '_') || 'default');
    async function up() {
        try { return (await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) })).ok; } catch (_) { return false; }
    }
    async function connect() {
        const { chromium } = require('playwright-core');
        const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
        b.on('disconnected', () => { if (browser === b) { browser = null; profileOf = null; } });
        return b;
    }
    async function close() {
        try {
            if (!browser?.isConnected() && await up()) browser = await connect();
            if (browser?.isConnected()) await (await browser.newBrowserCDPSession()).send('Browser.close').catch(() => { });
        } catch (_) { }
        browser = null;
        profileOf = null;
        for (let i = 0; i < 20 && await up(); i++) await wait(250);
    }
    /** His Chrome on this account's profile, opened behind your windows. */
    async function open(account) {
        if (browser?.isConnected() && profileOf === account) return browser;
        if (!fs.existsSync(CHROME_APP)) throw new Error('Jay needs Google Chrome Beta in Applications (google.com/chrome/beta). It stays separate from your own Chrome.');
        await close(); // another account's profile, or one left over from before a restart
        const profile = profileDir(account);
        fs.mkdirSync(profile, { recursive: true });
        await new Promise((resolve, reject) => execFile('open', ['-g', '-n', '-a', CHROME_APP, '--args',
            `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check',
            '--disable-extensions', '--disable-sync', '--window-size=1280,900',
            // Keeps working while it's behind your other windows.
            '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
            'about:blank'], err => (err ? reject(err) : resolve())));
        for (let i = 0; i < 60 && !(await up()); i++) await wait(250);
        if (!(await up())) throw new Error('Jay’s Chrome didn’t start.');
        browser = await connect();
        profileOf = account;
        return browser;
    }
    const watched = new WeakSet();
    async function tab(account) {
        const ctx = (await open(account)).contexts()[0];
        const pages = ctx.pages().filter(p => !p.isClosed());
        const page = pages.find(p => /tiktok\.com/.test(p.url())) || pages[0] || await ctx.newPage();
        // A half-made post asks "leave site?" on the way out: yes (it was never posted).
        if (!watched.has(page)) {
            watched.add(page);
            page.on('dialog', d => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => { }));
        }
        return { ctx, page };
    }

    /** Signed in, and as who: TikTok's own account endpoint, from inside his Chrome. */
    async function whoAmI(account) {
        const { ctx, page } = await tab(account);
        if (!(await ctx.cookies('https://www.tiktok.com')).some(c => c.name === 'sessionid' && c.value)) return { signedIn: false, handle: null };
        if (!/tiktok\.com/.test(page.url())) await page.goto('https://www.tiktok.com/tiktokstudio', { waitUntil: 'domcontentloaded' }).catch(() => { });
        const handle = await page.evaluate(async () => {
            try { return (await (await fetch('/passport/web/account/info/?aid=1988', { credentials: 'include' })).json())?.data?.username || null; } catch (_) { return null; }
        }).catch(() => null);
        return { signedIn: true, handle };
    }
    /** Checks the sign-in (opening his Chrome if it isn't) and remembers what it found. */
    async function check(account) {
        if (busy) throw new Error('Jay is posting right now. Try again in a minute.');
        const who = { ...(await whoAmI(account)), at: Date.now() };
        setAccount(account, { who });
        if (who.signedIn && mismatch(account, who.handle)) setAccount(account, { blocked: { reason: wrongAccount(account, who.handle), at: Date.now() } });
        return who;
    }
    const mismatch = (account, handle) => !!(handle && handleOf(account) && handle.toLowerCase() !== handleOf(account).toLowerCase());
    const wrongAccount = (account, handle) => `Jay’s Chrome is signed in to @${handle}, not @${handleOf(account)}. Sign out there and sign in to the right one.`;

    /** Brings his Chrome in front of you on TikTok: to sign in, or to clear a check. */
    async function show(account) {
        if (busy) throw new Error('Jay is posting right now. Try again in a minute.');
        const { page } = await tab(account);
        const { signedIn } = await whoAmI(account);
        if (!signedIn) await page.goto('https://www.tiktok.com/login', { waitUntil: 'domcontentloaded' }).catch(() => { });
        await page.bringToFront();
        execFile('open', ['-a', CHROME_APP]);
    }

    const chromeOpen = account => !!browser?.isConnected() && profileOf === account;
    /** What his Chrome shows right now, for his desk in the app; only while it's open on this account. */
    async function screen(account) {
        if (!chromeOpen(account)) return null;
        try {
            const pages = browser.contexts()[0].pages().filter(p => !p.isClosed());
            const page = pages.find(p => /tiktok\.com/.test(p.url())) || pages[0];
            return page ? await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }) : null;
        } catch (_) { return null; }
    }
    /** Opens his Chrome behind your windows on TikTok Studio, so his desk has something to show. */
    async function wake(account) {
        if (busy) return;
        const { page } = await tab(account);
        if (!/tiktok\.com/.test(page.url())) await page.goto('https://www.tiktok.com/tiktokstudio', { waitUntil: 'domcontentloaded' }).catch(() => { });
    }

    // ─── posting one clip ───
    async function shot(page, why) {
        try {
            fs.mkdirSync(SHOTS, { recursive: true });
            const file = path.join(SHOTS, `jay-${Date.now()}-${why}.png`);
            await page.screenshot({ path: file, timeout: 10000 });
            return file;
        } catch (_) { return null; }
    }
    // TikTok's "prove you're human" puzzles and "verify it's you": those are yours, never his.
    const hasCheck = page => page.evaluate(() => {
        const shown = el => { const r = el.getBoundingClientRect(); return r.width > 40 && r.height > 40 && getComputedStyle(el).visibility !== 'hidden'; };
        if ([...document.querySelectorAll('#captcha-verify-container, .captcha_verify_container, iframe[src*="captcha"], [class*="captcha" i]')].some(shown)) return true;
        return /Verify to continue|Drag the slider|Select \d objects|verify it.?s you/i.test(document.body?.innerText || '');
    }).catch(() => false);
    async function guard(page) {
        if (/\/login/.test(page.url())) throw new NeedsYou('TikTok signed Jay out. Sign in again in his Chrome.');
        if (await hasCheck(page)) throw new NeedsYou('TikTok wants a check (a puzzle or "verify it’s you"). Do it in Jay’s Chrome.');
    }
    // Pop-ups on the upload page: tips anywhere; before the upload also an old unsaved draft
    // ("Discard", only inside a pop-up, never the page's own Discard next to Post).
    async function clearPopups(page, beforeUpload) {
        const tips = [/^Got it$/i, /^Not now$/i, /^Skip$/i, /^OK$/i];
        for (const name of tips) {
            const b = page.getByRole('button', { name }).first();
            if (await b.isVisible().catch(() => false)) { await b.click().catch(() => { }); await human(400, 900); }
        }
        for (let i = 0; i < 5 && await page.locator('.react-joyride__overlay, .react-joyride__tooltip').count(); i++) {
            await page.locator('.react-joyride__tooltip button').last().click({ timeout: 3000 }).catch(() => page.keyboard.press('Escape'));
            await human(400, 900);
        }
        if (!beforeUpload) return;
        const b = page.locator('[role="dialog"], [class*="modal" i]').getByRole('button', { name: /^(Discard|Cancel)$/i }).first();
        if (await b.isVisible().catch(() => false)) { await b.click().catch(() => { }); await human(400, 900); }
    }

    // Chrome reads the clip off this Mac itself (Playwright's own way caps files at 50 MB over CDP).
    async function pickFile(page, file) {
        const cdp = await page.context().newCDPSession(page);
        try {
            const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector(\'input[type="file"]\')' });
            if (!result.objectId) throw new Error('TikTok’s upload page changed: no file box.');
            await cdp.send('DOM.setFileInputFiles', { files: [file], objectId: result.objectId });
        } finally {
            await cdp.detach().catch(() => { });
        }
    }

    async function postButton(page) {
        const byId = page.locator('button[data-e2e="post_video_button"]').first();
        if (await byId.count()) return byId;
        return page.getByRole('button', { name: /^Post$/ }).first();
    }
    const ready = b => b.evaluate(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('data-disabled') !== 'true').catch(() => false);

    // Types the caption like a person. A #tag gets TikTok's own suggestion picked when it's exactly
    // that tag, so it posts as a real hashtag.
    async function writeCaption(page, caption) {
        const box = page.locator('.public-DraftEditor-content[contenteditable="true"], div[contenteditable="true"]').first();
        await box.waitFor({ state: 'visible', timeout: 30000 });
        await box.click();
        await human(300, 700);
        await page.keyboard.press('Meta+A');
        await page.keyboard.press('Backspace');
        await human(400, 900);
        for (const w of caption.split(/(\s+)/).filter(Boolean)) {
            if (/^\s+$/.test(w)) {
                // A picked hashtag already ends in a space.
                if (!/\s$/.test((await box.innerText().catch(() => '')).replace(/ /g, ' '))) await page.keyboard.type(' ');
            } else if (/^#[\p{L}\p{N}_]+$/u.test(w)) {
                await page.keyboard.type(w, { delay: 60 + Math.random() * 60 });
                await wait(1600);
                const pick = (await page.evaluateHandle((t) => {
                    const editor = document.querySelector('[contenteditable="true"]');
                    for (const el of document.querySelectorAll('.mention-list-popover [role="option"], .hashtag-suggestion-item, [role="option"]')) {
                        if (editor?.contains(el) || !el.offsetParent) continue;
                        const name = el.querySelector('.hash-tag-topic')?.innerText || (el.innerText || '').trim().split(/\s/)[0];
                        if (name.replace(/^#/, '').toLowerCase() === t) return el;
                    }
                    return null;
                }, w.slice(1).toLowerCase())).asElement();
                if (pick) { await pick.click().catch(() => { }); await human(300, 600); }
            } else {
                await page.keyboard.type(w, { delay: 25 + Math.random() * 45 });
            }
        }
        await human(500, 1000);
        const got = await box.innerText().catch(() => '');
        if (flat(got) !== flat(caption)) throw new Error(`The caption came out wrong ("${got.slice(0, 80)}"), so he didn't post it.`);
    }

    async function postOne(item, account, step) {
        const file = path.join(dir, item.file);
        if (!fs.existsSync(file)) throw new Error('The clip file is gone from the output folder.');
        step('Opening TikTok');
        const { page } = await tab(account);
        const who = await whoAmI(account);
        setAccount(account, { who: { ...who, at: Date.now() } });
        if (!who.signedIn) throw new NeedsYou('Jay isn’t signed in to TikTok yet. Sign in once in his Chrome.');
        if (mismatch(account, who.handle)) throw new NeedsYou(wrongAccount(account, who.handle));
        await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await human(2500, 4000);
        await guard(page);
        await clearPopups(page, true);

        step('Uploading the clip');
        await page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 30000 }).catch(() => { throw new Error('TikTok’s upload page changed: no file box.'); });
        await pickFile(page, file);
        await human(2000, 3500);

        // Uploaded when Post turns on (up to 5 minutes for a slow upload).
        let btn = null;
        for (let i = 0; i < 150 && !btn; i++) {
            await guard(page);
            const b = await postButton(page);
            const status = await page.locator('[data-e2e="upload_status_container"]').first().innerText({ timeout: 2000 }).catch(() => '');
            const uploading = !/Uploaded/i.test(status);
            if (await b.count() && await ready(b) && !uploading) btn = b;
            else await wait(2000);
        }
        if (!btn) throw new Error('The upload never finished (the Post button stayed off).');
        await clearPopups(page, false);

        step('Writing the caption');
        await writeCaption(page, item.caption);
        await human(1500, 3000);
        await guard(page);

        step('Posting');
        await btn.scrollIntoViewIfNeeded().catch(() => { });
        await btn.click();
        // Done when TikTok leaves the upload page or says so; "Post now" answers its "still checking" pop-up.
        for (let i = 0; i < 45; i++) {
            await wait(2000);
            await guard(page);
            if (/tiktokstudio\/content|\/manage|tiktok\.com\/@/.test(page.url())) return;
            const body = await page.locator('body').innerText().catch(() => '');
            if (/(video|post) (has been|was) (posted|uploaded|published)|Your video is (being )?(posted|uploaded|published)|Manage your posts/i.test(body)) return;
            const now = page.getByRole('button', { name: /^Post now$/i }).first();
            if (await now.isVisible().catch(() => false)) { await human(600, 1200); await now.click().catch(() => { }); }
        }
        throw new Error('TikTok never confirmed the post.');
    }

    /** Posts the next clip in line for an account, right now. */
    async function postNext(account) {
        if (busy) return false;
        const item = read().items.filter(i => i.account === account && i.status === 'queued').sort((a, b) => a.addedAt - b.addedAt)[0];
        if (!item) return false;
        busy = { account, id: item.id, step: 'Starting' };
        change(s => { const it = s.items.find(i => i.id === item.id); if (it) it.status = 'posting'; });
        try {
            await postOne(item, account, (text) => { busy.step = text; });
            const postedAt = Date.now();
            change(s => {
                const it = s.items.find(i => i.id === item.id);
                if (it) Object.assign(it, { status: 'posted', postedAt, error: undefined });
                s.accounts[account] = { ...s.accounts[account], nextAt: postedAt + (settingsOf(s, account).gap + Math.random() * JITTER_MIN) * 60000 };
            });
            onNews(account, 'posted', item);
        } catch (e) {
            const needsYou = e instanceof NeedsYou;
            const reason = e.message.split('\n')[0].slice(0, 200);
            const page = browser?.isConnected() ? (await tab(account).catch(() => null))?.page : null;
            const picture = page ? await shot(page, needsYou ? 'check' : 'error') : null;
            change(s => {
                const it = s.items.find(i => i.id === item.id);
                if (needsYou) {
                    if (it) it.status = 'queued';
                    s.accounts[account] = { ...s.accounts[account], blocked: { reason, at: Date.now() } };
                } else if (it) Object.assign(it, { status: 'failed', error: reason, shot: picture });
            });
            onNews(account, needsYou ? 'needs_you' : 'failed', item, reason);
        } finally {
            busy = null;
        }
        return true;
    }

    // Every minute: the first account whose gap has passed and whose day isn't full posts one clip.
    async function tick() {
        if (busy) return;
        const s = read();
        for (const account of new Set(s.items.filter(i => i.status === 'queued').map(i => i.account))) {
            const set = settingsOf(s, account);
            if (set.blocked || (set.nextAt && Date.now() < set.nextAt) || state(account).postedToday >= set.perDay) continue;
            await postNext(account);
            return;
        }
    }
    // A clip left "posting" when the app quit goes back in line.
    change(s => { for (const i of s.items) if (i.status === 'posting') i.status = 'queued'; });
    setInterval(() => tick().catch(e => console.error(`Jay: ${e.message}`)), 60 * 1000);

    return {
        add, edit, remove, retry, unblock, setSettings, state, check, show, postNext, screen, wake, chromeOpen,
        isAuto: account => settingsOf(read(), account).auto,
        /** Each clip's spot in an account's line: { <file>: { id, status, postedAt } }. */
        files: account => Object.fromEntries(read().items.filter(i => i.account === account).map(i => [i.file, { id: i.id, status: i.status, postedAt: i.postedAt || null }])),
        busy: () => busy,
    };
}

module.exports = { createPoster };
