const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const http = require('node:http');
const root = process.cwd() + '/public/';
const lesson = require(root + 'lesson-tools');
const worksheet = require('./study-sheet-fixture.cjs');
const index = fs.readFileSync(root + 'index.html', 'utf8');
const css = [...index.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n');
const renderer = index.slice(index.indexOf('        function waveSpeedUnit('), index.indexOf('        let activeGraphDrag'));
const fixtures = [
    ['blood', 'How does blood circulation work?'],
    ['ions', 'Explain ionic bond formation.'],
    ['newton', "Explain Newton's laws of motion."],
    ['linear', 'Teach me about linear equations.'],
    ['water', 'Show me the water cycle.'],
].map(([id, prompt]) => [id, lesson.finalize('Explanation', prompt)]);
const layout = (wide) => `<!doctype html><html class="${wide ? 'dark' : 'light'}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
html,body{margin:0;width:100%;height:auto;overflow:auto}main{width:calc(100% - 24px);margin:12px auto} 
</style><link rel="stylesheet" href="/lesson-tools.css"><link rel="stylesheet" href="/product.css"><script src="/study-sheet.js"></script><script src="/lesson-tools.js"></script><body class="gsa-polished"><main></main><script>
function escapeHtmlRaw(value) {return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
const escapeAttr = escapeHtmlRaw;
${renderer}
const fixtures = ${JSON.stringify(fixtures)};
const main = document.querySelector('main');
main.innerHTML = fixtures.map(([id, reply]) => '<article id="'+id+'">'+renderInteractiveVisualizationHtml(LessonTools.parse(reply).visualizations,0)+'</article>').join('');
const $ = q => document.querySelector(q);
const checks = [];
function check(value, name) { checks.push({name, pass:!!value}); }
const click = q => $(q).click();
const wait = n => new Promise(resolve => setTimeout(resolve,n));
async function run() {
    check(document.querySelectorAll('article section').length === 5,'Rendered five lessons');
    check(document.documentElement.scrollWidth <= innerWidth,'No horizontal page overflow');
    check([...document.querySelectorAll('article section')].every(x=>x.getBoundingClientRect().width<=innerWidth),'Cards fit viewport');
    check(document.querySelectorAll('#blood .oxygen_rich.lesson-process-link').length===2 && document.querySelectorAll('#blood .oxygen_poor.lesson-process-link').length===2,'Two oxygen-rich and two oxygen-poor arrows');
    const lungs = '#blood li:nth-child(2) button';
    click(lungs);
    check($(lungs).getAttribute('aria-pressed')==='true' && $('#blood [role=status]').textContent.includes('pulmonary veins'),'Selecting lungs explains the stage');
    click('#blood [data-process-action=play]');
    await wait(100);
    const dot = $('#blood li:nth-child(2) i');
    const before = dot.style.transform;
    await wait(100);
    check(!dot.hidden && dot.style.transform!==before,'Play moves the blood marker');
    click('#blood [data-process-action=pause]');
    const paused = dot.style.transform;
    await wait(100);
    check(!dot.hidden && dot.style.transform===paused,'Pause holds marker in place');
    click('#blood [data-process-action=reset]');
    check($('#blood li:first-child button').getAttribute('aria-pressed')==='true' && dot.hidden,'Reset returns to right heart');
    click('#ions li:nth-child(2) button');
    check($('#ions [role=status]').textContent.includes('Na⁺'),'Ionic bond reveals electron transfer');
    const force = $('#newton input');
    force.value = '4'; force.dispatchEvent(new Event('input',{bubbles:true}));
    check($('#newton [data-lesson-output]').textContent==='4 m/s²','8 N produces 4 m/s²');
    const slider = $('#linear input');
    slider.value = '4'; slider.dispatchEvent(new Event('input',{bubbles:true}));
    check($('#linear svg polyline') && $('#linear output').textContent==='(2, 5)' && !$('#linear .graph-sample-marker').hasAttribute('visibility'),'Linear graph plots and explores y = 2x + 1');
    click('#water li:nth-child(2) button');
    check($('#water [role=status]').textContent.includes('clouds') && $('#water ol').dataset.loop==='true','Water cycle reveals condensation and loops');
    check(getComputedStyle(document.querySelector('.lesson-tool')).backgroundColor ===
        (innerWidth < 600 ? 'rgb(255, 255, 255)' : 'rgb(29, 29, 25)'), 'Theme colors applied');
    const worksheet = ${JSON.stringify(worksheet)};
    main.insertAdjacentHTML('beforeend', renderInteractiveVisualizationHtml([worksheet], 2));
    const sheet = $('.study-sheet');
    check(sheet.querySelector('svg text').textContent==='Rise' &&
        sheet.querySelector('svg polyline') && sheet.querySelector('.lesson-timeline'), 'Sheet draws vectors and embeds a visual in order');
    check(getComputedStyle(sheet.querySelector('.sheet-page')).gridTemplateColumns.split(' ').length ===
        (innerWidth < 600 ? 1 : 2), 'Sheet layout adapts to viewport');
    click('[data-sheet-jump]');
    check(document.activeElement === sheet.querySelector('.sheet-practice h4'), 'Jump to practice focuses the quiz');
    let saved;
    sheet.addEventListener('study-sheet-progress', event => { saved = event.detail; });
    click('[data-sheet-action=check]');
    check(sheet.querySelector('[role=status]').textContent.includes('every question'), 'Incomplete quiz asks for missing answers');
    click('[data-sheet-question="0"][data-sheet-choice="1"]');
    click('[data-sheet-question="1"][data-sheet-choice="0"]');
    click('[data-sheet-action=check]');
    check(sheet.textContent.includes('1/2 correct') && sheet.textContent.includes('You swapped the coordinates'), 'Wrong choice triggers its specific correction');
    check(sheet.querySelectorAll('fieldset').length===1 && sheet.querySelector('legend').textContent.includes('3x'), 'Targeted practice contains only the missed skill');
    click('[data-sheet-choice="1"]');
    click('[data-sheet-action=retest]');
    check(sheet.textContent.includes('1/1 correct on targeted practice'), 'Targeted practice is graded');
    sheet.outerHTML = renderInteractiveVisualizationHtml([{...worksheet,progress:saved}], 2);
    check($('.study-sheet').textContent.includes('1/1 correct on targeted practice'), 'Rerender restores graded progress');
    const engine = ${JSON.stringify(lesson.parse(lesson.finalize('A piston turns a crankshaft.', 'Sketch how an engine works', () => {}, true)).visualizations[0])};
    main.insertAdjacentHTML('beforeend', renderInteractiveVisualizationHtml([engine], 3));
    const showcase = $('.sheet-showcase');
    check(showcase?.querySelector('.sheet-drawing svg') && showcase.textContent.includes('Crankshaft'), 'Engine showcase has a labeled sketch');
    check(getComputedStyle(showcase.querySelector('.sheet-drawing svg')).backgroundColor === 'rgb(255, 255, 255)' &&
        getComputedStyle(showcase).backgroundColor === 'rgb(255, 255, 255)', 'Showcase paper stays white in both themes');
    check(!showcase.querySelector('.sheet-practice') && showcase.querySelectorAll('[data-process-stage]').length === 5, 'Showcase includes a four-stroke cycle and no quiz');
    window.results = checks;
}
run().catch(error=>{ window.results = [{name:error.message,pass:false}]; });
</script>`;

async function verify() {
    const server = http.createServer((req, res) => {
        if (['/lesson-tools.js', '/study-sheet.js', '/lesson-tools.css', '/product.css'].includes(req.url)) {
            res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
            return res.end(fs.readFileSync(root + req.url.slice(1)));
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(layout(req.url === '/desktop'));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({channel: 'chrome'});
        for (const [name, width, height] of [['desktop', 1100, 800], ['mobile', 390, 720]]) {
            const page = await browser.newPage({viewport: {width, height}, hasTouch: name === 'mobile'});
            await page.goto('http://127.0.0.1:' + server.address().port + '/' + name);
            await page.waitForFunction(() => Array.isArray(window.results));
            const checks = await page.evaluate(() => window.results);
            for (const check of checks) console.log(name + ': ' + check.name + ' ' + (check.pass ? 'PASS' : 'FAIL'));
            assert.deepEqual(checks.filter(check => !check.pass), []);
            await page.close();
        }
    } finally {
        await browser?.close();
        server.close();
    }
}

verify().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
