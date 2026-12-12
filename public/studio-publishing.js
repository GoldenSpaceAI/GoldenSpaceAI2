(function () {
'use strict';

const ar = () => document.documentElement.lang === 'ar';
const t = (en, arabic) => ar() ? arabic : en;
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const api = '/api/studio/publications';
let dialog, artifact, current, account, returnFocus;
let busy = false;

const errors = {
    invalid_html: ['Open a complete game to publish it.', 'افتح لعبة كاملة لنشرها.'],
    invalid_details: ['Enter a valid game name and description.', 'أدخل اسمًا ووصفًا صالحين للعبة.'],
    too_large: ['This game exceeds the 1 MB publishing limit.', 'حجم اللعبة يتجاوز حد النشر البالغ ١ ميغابايت.'],
    publication_limit: ['You can have 10 public games. Unpublish one or wait for a link to expire.', 'يمكنك نشر ١٠ ألعاب. ألغِ نشر إحدى الألعاب أو انتظر انتهاء صلاحية رابط.'],
    insufficient_credits: ['You need 30 Studio AI credits to publish. Add credits and try again.', 'تحتاج إلى ٣٠ رصيدًا من أرصدة الاستوديو للنشر. أضف رصيدًا وحاول مجددًا.'],
    review_pending: ['A game safety review is already running.', 'مراجعة أمان اللعبة جارية بالفعل.'],
    review_unavailable: ['The safety review is temporarily unavailable. Try again shortly.', 'مراجعة الأمان غير متاحة مؤقتًا. حاول مجددًا بعد قليل.'],
    republish_required: ['This game is saved privately. Reopen it from Your games to republish.', 'اللعبة محفوظة بشكل خاص. افتحها من قائمة ألعابك لإعادة نشرها.'],
    game_changed: ['The game changed during review. Reopen publishing and try again.', 'تغيرت اللعبة أثناء المراجعة. أعد فتح نافذة النشر وحاول مجددًا.'],
    rate_limit: ['Please wait a minute before trying again.', 'انتظر دقيقة قبل المحاولة مجددًا.']
};

function message(error) {
    if (error.code === 'unsafe_game' && !ar()) return error.message;
    if (error.code === 'unsafe_game') {
        return 'لم تجتز اللعبة مراجعة الأمان. احذف الروابط الخارجية وطلبات المعلومات الشخصية وأي محتوى ضار.';
    }
    return t(...(errors[error.code] || ['Could not complete that action. Please try again.', 'تعذّر إكمال العملية. حاول مجددًا.']));
}

async function request(path, method = 'GET', body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 65000);
    try {
        const res = await fetch(path, {
            method, headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            credentials: 'same-origin', signal: controller.signal
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { code: data.code });
        return data;
    } finally {
        clearTimeout(timer);
    }
}

function mountDialog() {
    if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.className = 'publication-dialog';
        dialog.id = 'publicationDialog';
        dialog.setAttribute('aria-labelledby', 'publicationTitle');
        dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
        dialog.addEventListener('close', () => returnFocus?.focus());
        document.body.appendChild(dialog);
    }
    dialog.dir = ar() ? 'rtl' : 'ltr';
    returnFocus = document.activeElement;
    if (!dialog.open) dialog.showModal();
}

function display(title, body) {
    dialog.innerHTML = '<div class="publication-head"><h2 id="publicationTitle">' + esc(title) +
        '</h2><button type="button" data-close aria-label="' + t('Close', 'إغلاق') + '">×</button></div>' + body;
    dialog.querySelector('[data-close]').onclick = () => { if (!busy) dialog.close(); };
}

const statusBox = '<div data-status role="status" aria-live="polite"></div>';
function status(text, error = false) {
    const area = dialog.querySelector('[data-status]');
    if (!area) return;
    area.textContent = text;
    area.classList.toggle('error', error);
}

function lock(isBusy) {
    busy = isBusy;
    dialog.querySelectorAll('button, input, textarea').forEach(el => {
        el.disabled = isBusy;
    });
}

function login() {
    const next = encodeURIComponent(location.pathname + location.search);
    display(t('Publish your game', 'انشر لعبتك'), '<p>' +
        t('Sign in to publish and manage your games.', 'سجّل الدخول لنشر ألعابك وإدارتها.') +
        '</p><a class="publication-primary" href="/login?next=' + next + '">' + t('Sign in', 'تسجيل الدخول') + '</a>');
}

function titleFor() {
    const match = String(artifact?.data || '').match(/<title[^>]*>([^<]{1,110})<\/title>/i);
    return (current?.title || match?.[1] || artifact?.title || '').trim().slice(0, 110);
}

function expiry(pub) {
    return new Intl.DateTimeFormat(ar() ? 'ar' : undefined, { dateStyle: 'medium', timeStyle: 'short' })
        .format(new Date(pub.expiresAt));
}

function pubUrl(pub) {
    return new URL(pub.path, location.origin).href;
}

function galleryLink() {
    return '<a href="/games" target="_blank" rel="noopener">' + t('Browse public games ↗', 'تصفّح الألعاب العامة ↗') + '</a>';
}

function gameForm() {
    const live = current?.active;
    const price = account.publishCredits;
    const heading = live ? t('Update your game', 'حدّث لعبتك') :
        current ? t('Republish your game', 'أعد نشر لعبتك') : t('Publish your game', 'انشر لعبتك');
    const gallery = '<a href="/games" target="_blank" rel="noopener">' +
        t('GoldenoAI Games', 'ألعاب GoldenoAI') + '</a>';
    const visibility = gallery + ' ' + t(
        'is a public gallery. Anyone can play your game and see its name and description. Your Studio chat stays private.',
        'معرض عام. يمكن للجميع لعب لعبتك ورؤية اسمها ووصفها. تبقى محادثتك في الاستوديو خاصة.');
    const safety = t(
        'AI reviews your game and listing before they go live. Harmful content and games that request personal information are blocked. If the review rejects your game, nothing goes live and you aren’t charged.',
        'يراجع الذكاء الاصطناعي لعبتك وبياناتها قبل النشر. تُحظر الألعاب التي تتضمن محتوى ضارًا أو تطلب معلومات شخصية. إذا رُفضت اللعبة، فلن تُنشر ولن يُخصم أي رصيد.');
    const terms = live ? t(
        'Updates are free. Your current link and expiration date stay the same.',
        'التحديثات مجانية. يبقى رابطك الحالي وتاريخ انتهائه كما هما.') : t(
        'After approval, publishing costs ' + price + ' credits (' + price + ' cents) and creates a shareable link for 30 days. Updating a live game is always free. Your game stays saved in Studio after the link expires.',
        'بعد الموافقة، يكلف النشر ' + price + ' رصيدًا من أرصدة الاستوديو وينشئ رابطًا قابلًا للمشاركة لمدة ٣٠ يومًا. تبقى لعبتك محفوظة في الاستوديو بعد انتهاء الرابط.');
    const info = '<section aria-label="' + t('What happens when you publish', 'ماذا يحدث عند النشر') +
        '"><p>' + visibility + '</p><p>' + safety + '</p><p>' + terms + '</p></section>';
    const action = live ? t('Update for free', 'حدّث مجانًا') :
        t('Review & publish · ' + price + ' credits', 'راجع وانشر · ' + price + ' رصيدًا');
    display(heading, info + '<form data-game-form>' +
        '<label class="publication-label">' + t('Game name', 'اسم اللعبة') +
        '<input name="title" maxlength="110" required value="' + esc(titleFor()) + '"></label>' +
        '<label class="publication-label">' + t('Description', 'الوصف') +
        '<textarea name="description" maxlength="400" rows="3" required>' + esc(current?.description || '') + '</textarea></label>' +
        '<label class="publication-creator"><input type="checkbox" name="showCreator"' + (current?.showCreator ? ' checked' : '') +
        '><span><strong>' + t('Show my creator name', 'أظهر اسمي كمنشئ') + '</strong><small>' + t('Display your name in the gallery and on the game page.', 'اعرض اسمك في المعرض وصفحة اللعبة.') + '</small></span></label>' +
        (live ? '<div class="publication-link"><label>' + t('Link expires ', 'ينتهي الرابط في ') + esc(expiry(current)) +
            '</label><input aria-label="' + t('Public game link', 'رابط اللعبة العام') + '" readonly value="' + esc(pubUrl(current)) +
            '"><button type="button" data-copy>' + t('Copy link', 'نسخ الرابط') + '</button><a href="' + esc(pubUrl(current)) +
            '" target="_blank" rel="noopener">' + t('Play game ↗', 'العب ↗') + '</a></div>' : '') +
        statusBox + '<div class="publication-actions"><button class="publication-primary" type="submit">' + action + '</button>' +
        (live ? '<button type="button" data-unpublish>' + t('Unpublish', 'إلغاء النشر') + '</button>' : '') +
        (!live && current ? '<button type="submit" data-save-private>' + t('Save privately for free', 'احفظ بشكل خاص مجانًا') + '</button>' : '') +
        '<button type="button" data-library>' + t('Your games', 'ألعابك') + '</button>' + galleryLink() + '</div></form>');
    dialog.querySelector('[data-game-form]').onsubmit = publish;
    dialog.querySelector('[data-library]').onclick = showLibrary;
    if (live) {
        dialog.querySelector('[data-copy]').onclick = event => copy(current, event.currentTarget);
        dialog.querySelector('[data-unpublish]').onclick = () => confirmUnpublish(current, gameForm);
    }
}

function save(pub) {
    const context = window.studioPublicationContext;
    if (artifact) {
        artifact.publication = pub;
        context?.save(artifact);
    } else context?.changed(pub);
    current = pub;
    refresh(context?.get());
}

async function publish(event) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const title = fields.get('title').trim(), description = fields.get('description').trim();
    if (!title || !description) {
        status(t('Enter a game name and description.', 'أدخل اسمًا ووصفًا للعبة.'), true);
        return;
    }
    const live = current?.active;
    const privateSave = event.submitter?.hasAttribute('data-save-private');
    const update = live || privateSave;
    const path = current ? api + '/' + current.id + (update ? '' : '/publish') : api;
    const html = artifact ? String(artifact.data || '') : undefined;
    lock(true);
    status(privateSave ? t('Saving your game…', 'جارٍ حفظ اللعبة…') :
        t('AI is checking your game…', 'جارٍ مراجعة أمان اللعبة…'));
    try {
        const data = await request(path, update ? 'PUT' : 'POST', { title, description, html, showCreator: fields.has('showCreator') });
        save(data.publication);
        busy = false;
        gameForm();
        status(privateSave ? t('Game saved privately. No credits charged.', 'تم حفظ اللعبة بشكل خاص دون خصم أرصدة.') :
            live ? t('Game updated. No credits charged.', 'تم تحديث اللعبة بدون خصم أرصدة.') :
                t('Your game is live in the public gallery.', 'لعبتك منشورة في معرض الألعاب.'));
        if (!update) window.studioPublicationContext?.refreshCredits();
    } catch (error) {
        lock(false);
        if (error.code === 'login_required') login();
        else status(message(error), true);
    }
}

async function copy(pub, button) {
    try {
        await navigator.clipboard.writeText(pubUrl(pub));
        button.textContent = t('Copied', 'تم النسخ');
        setTimeout(() => { button.textContent = t('Copy link', 'نسخ الرابط'); }, 1500);
    } catch (_) {
        status(t('Open the game and copy the address from your browser.', 'افتح اللعبة وانسخ الرابط من المتصفح.'));
    }
}

function confirmUnpublish(pub, done) {
    dialog.querySelector('.publication-confirm')?.remove();
    const area = document.createElement('div');
    area.className = 'publication-confirm';
    area.innerHTML = '<p>' + t('This closes the public link immediately. You can republish your saved game later for 30 credits.',
        'سيُغلق الرابط العام فورًا. يمكنك إعادة نشر اللعبة المحفوظة لاحقًا مقابل ٣٠ رصيدًا.') +
        '</p><button type="button" class="publication-danger" data-confirm>' + t('Confirm unpublish', 'تأكيد إلغاء النشر') +
        '</button><button type="button" data-cancel>' + t('Cancel', 'إلغاء') + '</button>';
    dialog.appendChild(area);
    area.querySelector('[data-cancel]').onclick = () => area.remove();
    area.querySelector('[data-confirm]').onclick = async () => {
        lock(true);
        try {
            const data = await request(api + '/' + pub.id, 'DELETE');
            if (artifact?.publication?.id === pub.id) save(data.publication);
            else window.studioPublicationContext?.changed(data.publication);
            busy = false;
            done();
            status(t('Link closed. Your game is still saved privately.', 'أُغلق الرابط. ما زالت لعبتك محفوظة بشكل خاص.'));
        } catch (error) {
            lock(false);
            status(message(error), true);
        }
    };
}

function profileNav(selected) {
    return '<nav class="profile-tabs" aria-label="Studio profile">'+['Overview','My Games','Settings'].map(tab=>'<button type="button" data-profile-tab="'+tab+'" aria-pressed="'+(selected===tab)+'">'+tab+'</button>').join('')+'</nav>';
}
function wireProfileTabs() {
    dialog.querySelectorAll('[data-profile-tab]').forEach(b=>b.onclick=()=>showLibrary(b.dataset.profileTab));
}
async function showLibrary(tab = 'My Games') {
    if(typeof tab!=='string') tab='My Games';
    if(tab==='Settings'){
        display('Studio profile',profileNav(tab)+'<p><a href="/#account-settings">Account settings</a></p><p><a href="/my-plan">Subscription and credit usage</a></p>');
        wireProfileTabs(); return;
    }
    if(tab==='Overview'){
        display('Studio profile',profileNav(tab)+statusBox+'<div class="studio-stats"></div>');wireProfileTabs();
        const stats=dialog.querySelector('.studio-stats');status('Loading your activity…');
        try{
            const [library,activity]=await Promise.all([request(api),request('/api/feature-usage')]);
            if(!stats.isConnected)return;
            const games=library.publications||[],usage=activity.usage||{};
            const values=[['Saved games',games.length],['Game clicks',games.reduce((n,g)=>n+Number(g.plays||0),0)],['Images today',usage.images?.today],['Videos',usage.videos?.total],['Media searches today',usage.pexels?.searches]];
            stats.innerHTML=values.map(([label,value])=>'<div><strong>'+esc(value??'—')+'</strong><small>'+label+'</small></div>').join('');status('');
        }catch(error){if(stats.isConnected){if(error.code==='login_required')login();else status(message(error),true);}}
        return;
    }
    artifact = null;
    current = null;
    display(t('Your games', 'ألعابك'), profileNav(tab)+'<p>' +
        t('Manage your public links and republish saved games.', 'أدر روابط الألعاب العامة وأعد نشر ألعابك المحفوظة.') + '</p>' +
        galleryLink() + statusBox + '<div class="publication-list"></div>');
    wireProfileTabs();
    status(t('Loading…', 'جارٍ التحميل…'));
    try {
        account = await request(api);
        const list = dialog.querySelector('.publication-list');
        if (!list) return;
        const games = account.publications || [];
        const count = games.filter(pub => pub.active).length;
        status(t(count + ' of ' + account.maxActive + ' public game slots used.',
            count + ' من أصل ' + account.maxActive + ' ألعاب عامة منشورة.'));
        games.forEach(pub => {
            const row = document.createElement('section');
            row.className = 'publication-row';
            const state = pub.active ? t('Public · expires ', 'منشورة · تنتهي في ') + expiry(pub) :
                t('Private · no active link', 'خاصة · لا يوجد رابط نشط');
            row.innerHTML = '<div><strong>' + esc(pub.title) + '</strong><span>' + esc(state) + ' · ' + Number(pub.plays || 0) + ' clicks' + (pub.active ? ' · ' + Math.max(0,Math.ceil((Date.parse(pub.expiresAt)-Date.now())/86400000))+' days left' : '') + '</span></div><nav>' +
                (pub.active ? '<a target="_blank" rel="noopener" href="' + esc(pubUrl(pub)) + '">' + t('Play ↗', 'العب ↗') +
                    '</a><button data-copy>' + t('Copy link', 'نسخ الرابط') + '</button><button data-remove>' +
                    t('Unpublish', 'إلغاء النشر') + '</button>' : '') +
                (pub.hasSavedCode ? '<button data-open>' + (pub.active ? t('Update · Free', 'تعديل بيانات اللعبة') :
                    t('Republish · 30 credits', 'إعادة النشر')) + '</button>' : '') + '</nav>';
            if (pub.active) {
                row.querySelector('[data-copy]').onclick = event => copy(pub, event.currentTarget);
                row.querySelector('[data-remove]').onclick = () => confirmUnpublish(pub, showLibrary);
            }
            if (pub.hasSavedCode) row.querySelector('[data-open]').onclick = () => { current = pub; gameForm(); };
            list.appendChild(row);
        });
    } catch (error) {
        if (error.code === 'login_required') login();
        else status(message(error), true);
    }
}

async function open(item) {
    if (item?.kind !== 'code' || busy) return;
    mountDialog();
    artifact = item;
    current = null;
    display(t('Publish your game', 'انشر لعبتك'), statusBox);
    status(t('Loading…', 'جارٍ التحميل…'));
    try {
        account = await request(api);
        if (!dialog.open || artifact !== item) return;
        current = account.publications.find(pub => pub.id === item.publication?.id) || null;
        gameForm();
    } catch (error) {
        if (error.code === 'login_required') login();
        else status(message(error), true);
    }
}

function refresh(item) {
    const button = document.getElementById('publishGame');
    if (!button) return;
    button.hidden = item?.kind !== 'code';
    const live = item?.publication?.active && Date.parse(item.publication.expiresAt) > Date.now();
    button.textContent = live ? t('Share game', 'مشاركة اللعبة') : t('Publish game', 'نشر اللعبة');
}

function mount() {
    const actions = document.querySelector('.preview-actions');
    if (actions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.id = 'publishGame';
        button.className = 'publish-game-button';
        button.onclick = () => open(window.studioPublicationContext?.get());
        actions.prepend(button);
        refresh(window.studioPublicationContext?.get());
    }
    const target = document.querySelector('.studio-home-actions') || document.querySelector('.side-nav');
    if (target) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'published-library-button';
        button.textContent = t('Profile', 'الملف الشخصي');
        button.onclick = () => { window.parent.location.assign('/profile'); };
        target.appendChild(button);
    }
    new MutationObserver(() => {
        refresh(window.studioPublicationContext?.get());
        document.querySelectorAll('.published-library-button').forEach(button => {
            button.textContent = t('Profile', 'الملف الشخصي');
        });
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

window.StudioPublishing = { open, refresh };
if(new URLSearchParams(location.search).get('view')==='games')window.addEventListener('load',()=>{mountDialog();showLibrary('My Games')});
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
else mount();
})();
