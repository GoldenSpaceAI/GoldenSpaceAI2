(() => {
    const composerId = document.currentScript.dataset.composer;
    const field = document.getElementById(composerId);
    if (!field) return;

    function restrict(banned) {
        field.readOnly = true;
        field.placeholder = banned ? 'This account has view-only access.' : 'Account requests are suspended pending review.';
        for (const id of composerId === 'messageInput' ? ['sendBtn', 'writingSend'] : ['send', 'plusBtn']) {
            const button = document.getElementById(id);
            if (button) button.disabled = true;
        }
    }

    fetch('/api/account-restriction', {cache:'no-store'})
        .then(response => response.ok ? response.json() : null)
        .then(state => { if (state?.viewOnly) restrict(state.banned); })
        .catch(() => {});
})();
