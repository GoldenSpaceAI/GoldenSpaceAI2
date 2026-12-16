const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const express = require('express');
const path = require('node:path');

const app = express();
app.use(express.static(path.join(__dirname, '../public')));
app.get('*', (_req, res) => res.status(404).end());

const long = ('This announcement includes a long message to test the readable layout. '.repeat(6)) + 'End of the announcement.';
const notices = [
    { id: 'limit', title: 'Plan usage limit reached', message: 'Review your plan.', category: 'usage_limit', createdAt: '2026-12-15T11:00:00Z' },
    { id: 'release', title: 'A new study tool', message: long, category: 'admin_announcement', createdAt: '2026-12-14T10:00:00Z' },
    { id: 'security', title: 'Account sign-in', message: 'A new device signed in.', category: 'security', createdAt: '2026-12-13T10:00:00Z', readAt: '2026-12-13T11:00:00Z' },
    { id: 'general', title: 'Account update', message: '<b>Literal text</b>', category: 'other', createdAt: '2026-12-12T10:00:00Z', readAt: '2026-12-12T11:00:00Z' }
];

async function check(browser, url, { name, width, height, light }) {
    const page = await browser.newPage({ viewport: { width, height }, serviceWorkers: 'block', reducedMotion: name === 'mobile' ? 'reduce' : 'no-preference' });
    try {
        let rows = structuredClone(notices);
        let rejectRead = false;
        const updates = [];
        await page.route('**/*', async route => {
            const request = route.request();
            const target = new URL(request.url());
            if (target.origin !== url) return route.abort();
            if (target.pathname === '/api/notifications') {
                return route.fulfill({ json: { ok: true, notifications: rows, unread: rows.filter(row => !row.readAt).length } });
            }
            if (target.pathname === '/api/notifications/read') {
                const { ids } = request.postDataJSON();
                updates.push(ids);
                if (rejectRead) return route.fulfill({ status: 500, json: { ok: false } });
                rows = rows.map(row => ids.length && !ids.includes(row.id) ? row : { ...row, readAt: row.readAt || new Date().toISOString() });
                return route.fulfill({ json: { ok: true } });
            }
            if (target.pathname === '/api/auth/status') return route.fulfill({ json: { ready: true, guest: true } });
            if (target.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
            return route.continue();
        });
        await page.goto(url);
        const launcher = page.locator('#messagesContainer .native-work-cards');
        await launcher.waitFor({timeout:7000});
        assert.equal(await launcher.locator('button svg').count(),8);
        assert.ok(await launcher.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await launcher.locator('[data-tool="document"]').click();
        assert.ok(await page.locator('#messageInput').evaluate(el=>el===document.activeElement));
        await page.evaluate(isLight => document.documentElement.classList.toggle('light', isLight), light);
        const bell = page.locator('#accountGuestRow .notification-trigger');
        if (name === 'mobile' && !await page.evaluate(() => document.body.classList.contains('chats-open'))) await page.getByRole('button', { name: 'Chat history' }).click();
        await page.waitForFunction(() => document.querySelector('#accountGuestRow .notification-badge').textContent === '2');
        await bell.click();
        const dialog = page.getByRole('dialog', { name: 'Notifications' });
        await dialog.waitFor();
        assert.equal(await dialog.locator('#pushToggleBtn').count(), 1);
        await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
        const rect = await dialog.boundingBox();
        assert.ok(Math.abs(rect.x + rect.width / 2 - width / 2) < 1);
        assert.ok(Math.abs(rect.y + rect.height / 2 - height / 2) < 1);
        assert.ok(rect.height <= height * .8 + 1);
        assert.ok(name === 'mobile' ? rect.width >= width - 24 : rect.width >= 520 && rect.width <= 560);
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden');
        const color = await dialog.evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(color, light ? 'rgb(255, 255, 255)' : 'rgb(27, 29, 33)');
        const close = dialog.getByRole('button', { name: 'Close notifications' });
        assert.ok(await close.evaluate(el => document.activeElement === el));
        await page.keyboard.press('Shift+Tab');
        assert.ok(await page.evaluate(() => document.getElementById('notificationPanel').contains(document.activeElement)));
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
        assert.ok(await bell.evaluate(el => document.activeElement === el));
        await bell.click();
        await dialog.waitFor();
        await page.mouse.click(2, 2);
        await dialog.waitFor({state:'hidden'});
        assert.ok(await bell.evaluate(el => document.activeElement === el));

        await bell.click();
        await dialog.waitFor();
        await dialog.getByRole('tab', { name: 'All', exact: true }).focus();
        await page.keyboard.press('ArrowRight');
        assert.equal(await dialog.getByRole('tab', { name: 'Unread' }).getAttribute('aria-selected'), 'true');
        await page.keyboard.press('ArrowRight');
        assert.equal(await dialog.getByRole('tab', { name: 'Announcements' }).getAttribute('aria-selected'), 'true');
        assert.equal(await dialog.getByRole('article').count(), 1);
        assert.equal(await dialog.getByText('End of the announcement.', { exact: false }).count(), 0);
        await dialog.getByRole('button', { name: 'View details' }).click();
        assert.ok(await dialog.getByText('End of the announcement.', { exact: false }).isVisible());
        await dialog.getByRole('button', { name: 'Show less' }).click();
        await dialog.getByRole('tab', { name: 'All', exact: true }).click();
        assert.equal(await dialog.getByRole('article').count(), 4);
        assert.equal(await dialog.locator('time').count(), 4);
        assert.equal(await dialog.getByRole('link', { name: 'View plan' }).getAttribute('href'), '/my-plan');
        assert.ok(await dialog.getByText('<b>Literal text</b>', { exact: true }).isVisible());
        const limit = dialog.locator('[data-notice-id=limit]');
        rejectRead = true;
        await limit.getByRole('button', { name: 'Mark as read' }).click();
        await dialog.getByText('Couldn’t mark notifications as read. Try again.').waitFor();
        assert.equal(await dialog.locator('#notificationCount').textContent(), '2');
        rejectRead = false;
        await limit.getByRole('button', { name: 'Mark as read' }).click();
        await dialog.getByText('Notification marked as read.', {exact:true}).waitFor();
        assert.equal(await dialog.locator('#notificationCount').textContent(), '1');
        await dialog.getByRole('button', { name: 'Mark all as read' }).click();
        await dialog.getByText('All notifications marked as read.').waitFor();
        assert.deepEqual(updates, [['limit'], ['limit'], []]);
        assert.equal(await dialog.locator('#notificationCount').textContent(), '0');
        assert.ok(await bell.locator('.notification-badge').evaluate(el => el.hidden));
        await dialog.getByRole('tab', { name: 'Unread' }).click();
        assert.ok(await dialog.getByText('No unread notifications.').isVisible());
        rows = [];
        await close.click();
        await dialog.waitFor({state:'hidden'});
        await bell.click();
        await dialog.getByText('You’re all caught up!').waitFor();
        await dialog.getByRole('tab', { name: 'Announcements' }).click();
        assert.ok(await dialog.getByText('No announcements yet.').isVisible());
        await close.click();
        await dialog.waitFor({state:'hidden'});
        console.log(name + ' notification modal checks passed');
    } catch (error) {
        console.error(name + ' notification state', await page.locator('#notificationPanel').evaluate(el => ({
            open: el.open, focus: document.activeElement?.getAttribute('aria-label'), rect: el.getBoundingClientRect().toJSON(),
            color: getComputedStyle(el).backgroundColor, text: el.textContent.trim().slice(0, 300)
        })).catch(() => null));
        throw error;
    } finally {
        await page.close();
    }
}

async function run() {
    const server = app.listen(0, '127.0.0.1');
    let browser;
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const url = 'http://127.0.0.1:' + server.address().port;
        browser = await chromium.launch({ channel: 'chrome' });
        for (const width of [375,1100]) {
            const page = await browser.newPage({viewport:{width,height:800}});
            page.setDefaultTimeout(5000);
            let sent = false;
            await page.route('**/*', route => {
                const request = route.request();
                if (!request.url().startsWith(url)) return route.abort();
                if (!request.url().includes('/api/')) return route.continue();
                if (request.url().endsWith('/email/preview')) {
                    const b = request.postDataJSON();
                    return route.fulfill({json:{html:require('../mail').announcementEmail(b.title,b.message,b.linkLabel,b.linkUrl,'#')}});
                }
                if (request.url().endsWith('/api/admin/users')) return route.fulfill({json:{ok:true,users:[{id:'11111111-1111-4111-8111-111111111111',email:'test@example.org',plan:'free'}],meta:{}}});
                if (request.url().includes('/api/admin/users/11111111-1111-4111-8111-111111111111/usage')) return route.fulfill({json:{plan:'free',label:'Free',quotas:[],featureUsage:{},credits:{available:{}},feedback:{},mediaCounts:{images:{total:12,today:2,costUsd:0.24},videos:{total:3,costUsd:1.35,unpriced:1}}}});
                if (request.url().includes('/api/admin/users/11111111-1111-4111-8111-111111111111/media')) {
                    const kind = new URL(request.url()).searchParams.get('kind');
                    return route.fulfill({json:{items:kind==='image'?[{kind:'image',url:'https://example.org/generated.png'}]:[{kind:'video',url:'/api/admin/users/11111111-1111-4111-8111-111111111111/videos/vid_22222222-2222-4222-8222-222222222222'}],more:false}});
                }
                if (request.url().endsWith('/api/admin/whatsapp-credits')) {
                    const body = request.postDataJSON();
                    assert.equal(body.aiCredits, 50);
                    assert.equal(body.mediaCredits, 25);
                    assert.equal(body.durationDays, 480);
                    return route.fulfill({json:{ok:true,email:'test@example.org',expiresAt:new Date(Date.now()+480*86400000).toISOString(),available:{studioAi:50,media:25}}});
                }
                if (request.method()==='POST') sent = true;
                return route.fulfill({json:{ok:true,users:[]}});
            });
            await page.goto(url+'/studio.html?tool=video');
            assert.equal(await page.locator('#videoDuration option[value="60"]').count(), 1);
            assert.equal(await page.locator('#videoDuration option[value="60"]').innerText(), '60 seconds · two scenes');
            await page.goto(url+'/admin-users.html');
            await page.locator('tr.user-row-clickable').first().click();
            assert.match(await page.locator('#usageDetailQuotas').innerText(), /Images generated\s+12\s+2 today · \$0\.2400 recorded cost/);
            assert.match(await page.locator('#usageDetailQuotas').innerText(), /Videos generated\s+3\s+\$1\.35 recorded cost/);
            assert.equal(await page.locator('.media-summary h3').innerText(), 'Media');
            assert.doesNotMatch(await page.locator('#usageDetailQuotas').innerText(), /Studio activity & credits/);
            await page.locator('#accountMediaList img').first().waitFor();
            await page.getByRole('button',{name:'Videos',exact:true}).click();
            await page.locator('#accountMediaList video[controls]').first().waitFor();
            await page.locator('.usage-detail-close').click();
            await page.fill('#broadcastTitle','A new guide');
            await page.fill('#broadcastMessage','Welcome');
            await page.fill('#broadcastLinkLabel','Explore');
            await page.fill('#broadcastLinkUrl','https://example.org/guide');
            await page.click('#reviewEmail');
            const link = page.frameLocator('#mailReview iframe').getByText('Explore',{exact:true});
            assert.equal(await link.getAttribute('href'),'https://example.org/guide');
            await page.goto(url+'/admin-whatsapp.html');
            const days = page.locator('#customDurationDays');
            assert.ok(await days.isHidden());
            await page.check('input[value="custom"]');
            await days.fill('480');
            assert.ok(await days.evaluate(el=>el.checkValidity()));
            await page.check('input[value="regular"]');
            assert.ok(await days.isDisabled() && await days.isHidden());
            await page.locator('#creditUser').selectOption('11111111-1111-4111-8111-111111111111');
            await page.fill('#creditAi','50');
            await page.fill('#creditMedia','25');
            await page.selectOption('#creditExpiry','custom');
            await page.fill('#creditCustomDays','480');
            page.once('dialog',dialog=>dialog.accept());
            await page.click('#creditForm button[type="submit"]');
            await page.getByText('Granted. test@example.org',{exact:false}).waitFor();
            assert.equal(sent,false);
            await page.close();
            console.log('Admin preview and duration controls passed',width);
        }
        await check(browser, url, { name: 'desktop', width:1100, height:800, light:false });
        await check(browser, url, { name: 'mobile', width:375, height:740, light:true });
    } finally {
        await browser?.close();
        server.close();
    }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
