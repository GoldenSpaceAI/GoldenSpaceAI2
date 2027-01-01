'use strict';

/* Give each reply and study card the reading direction of its own language,
   whichever language the interface is set to. */
(() => {
    const blocks = '.ai-content, .message.user [data-text], .quiz-card, .lesson-tool, .visualization-card, .study-widget';
    const rtl = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/g;
    const ltr = /[A-Za-z\u00C0-\u024F]/g;

    function direction(text) {
        const sample = String(text || '').slice(0, 4000);
        const right = (sample.match(rtl) || []).length;
        const left = (sample.match(ltr) || []).length;
        if (!right && !left) return '';
        // Arabic answers often quote Latin terms and units, so a clear share of Arabic is enough.
        return right > left * 0.6 ? 'rtl' : 'ltr';
    }
    if (typeof module === 'object' && module.exports) { module.exports = { direction }; return; }

    const container = document.getElementById('messagesContainer');
    if (!container) return;
    let waiting = false;
    function update() {
        waiting = false;
        for (const block of container.querySelectorAll(blocks)) {
            const value = direction(block.textContent);
            if (value && block.dir !== value) block.dir = value;
        }
    }
    function schedule() {
        if (waiting) return;
        waiting = true;
        requestAnimationFrame(update);
    }
    new MutationObserver(schedule).observe(container, { childList: true, subtree: true, characterData: true });
    schedule();
})();
