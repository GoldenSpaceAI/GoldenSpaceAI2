'use strict';

(() => {
    let paused = true;
    const noticeUrl = '/video-paused';
    const request = /^(?:(?:please|(?:can|could|would|will) you(?: please)?)\s+)?(?:make|create|generate|render|produce)\s+(?:(?!(?:about|for|of|to|on|showing|featuring|prompt|script)\b)[\p{L}\p{N}:–-]+\s+){0,8}(?:videos?|clips?|reels?|animations?)\b(?!\s+(?:editor|player|generator|script|prompt|ideas?|description|title|caption|outline|storyboard|game)\b)/iu;

    function openNotice() {
        const tab = window.open('about:blank', '_blank');
        if (tab) {
            tab.opener = null;
            tab.location.replace(noticeUrl);
            return;
        }

        let dialog = document.getElementById('video-pause-dialog');
        if (!dialog) {
            dialog = document.createElement('dialog');
            dialog.id = 'video-pause-dialog';
            dialog.className = 'video-pause-dialog';
            dialog.setAttribute('aria-labelledby', 'video-pause-dialog-title');
            try {
                const theme = localStorage.getItem('goldenspaceai2_theme');
                if (theme === 'light' || theme === 'dark') dialog.dataset.videoTheme = theme;
            } catch (_) {}
            dialog.innerHTML = `
                <div class="video-pause-brand"><img src="/icon-192-round.png" alt="" width="34" height="34"> GoldenoAI</div>
                <h2 id="video-pause-dialog-title">Video generation is currently paused</h2>
                <p>We’ve paused new video requests while we work on the service. Saved videos are still available.</p>
                <p class="video-pause-credit">No Media credits were used for this request.</p>
                <p class="video-pause-team">The GoldenoAI Team</p>
                <form method="dialog"><button class="video-pause-action" autofocus>Back to GoldenoAI</button></form>
            `;
            document.body.append(dialog);
        }
        if (!dialog.open) dialog.showModal();
    }

    window.GoldenoVideo = {
        isRequest(text) {
            return request.test(String(text || '').trim());
        },
        openNotice,
        openIfPaused() {
            if (!paused) return false;
            openNotice();
            return true;
        }
    };

    fetch('/api/studio/video-availability', { cache: 'no-store' }).then(async response => {
        if (response.ok && (await response.json()).paused === false) paused = false;
        if (paused) {
            // CSS shows a Paused badge on video buttons, including ones drawn later.
            if (response.ok) document.documentElement.dataset.videoPaused = 'true';
            for (const label of document.querySelectorAll('[data-video-state-copy]')) {
                label.textContent = label.dataset.videoStateCopy;
            }
        }
    }).catch(() => {});
})();
