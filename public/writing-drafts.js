(() => {
  const instruction = '\n\nWhen the user requests a draft or revision of text they can use directly (email, reply, essay, post, letter, script, or similar), put only the finished wording between [[DRAFT]] and [[/DRAFT]] on their own lines. Use plain text inside, including a subject line when useful. Keep any explanation outside. Do not use these markers for ordinary answers, code, or structured artifacts.';
  const escape = text => text.replace(/[&<>"']/g, char => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  })[char]);

  const icons = {
    document: '<path d="M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm7 0v5h4M9 12h6m-6 4h6"/>',
    edit: '<path d="m14 6 4 4M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15l-1 5Z"/>',
    done: '<path d="m5 12 4 4L19 6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'
  };

  function icon(name) {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      icons[name] + '</svg>';
  }

  function draftReadingView(text) {
    const first = /^([^\r\n]+)\r?\n(?:[ \t]*\r?\n)?/.exec(text);
    if (!first) return { title: '', body: text };
    const line = first[1].trim();
    const subject = /^(?:Subject|الموضوع)\s*:\s*(.+)$/i.exec(line);
    if (subject) return { title: line, body: text.slice(first[0].length) };
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    const standalone = /\r?\n[ \t]*\r?\n$/.test(first[0]);
    const simpleTitle = standalone && /^[\p{L}\p{N}][^.!?؟،:]{0,71}$/u.test(line) &&
      !/^(?:hi|hello|dear|hey|مرحبا|عزيزي|عزيزتي)\b/i.test(line);
    if ((heading || simpleTitle) && text.slice(first[0].length).trim()) {
      return { title: heading ? heading[1] : line, body: text.slice(first[0].length) };
    }
    return { title: '', body: text };
  }

  function render(text, renderProse, streaming = false) {
    const parts = String(text ?? '').split(/(?:^|\n)[ \t]*\[\[DRAFT\]\][ \t]*\r?\n/i);
    if (parts.length === 1) return renderProse(text);
    return renderProse(parts.shift()) + parts.map(part => {
      const end = /(?:^|\n)[ \t]*\[\[\/DRAFT\]\][ \t]*(?:\r?\n|$)/i.exec(part);
      const draft = (end ? part.slice(0,end.index) : part).trim();
      if (streaming && !end) return '<div class="writing-draft-streaming">' + renderProse(draft) + '</div>';
      const arabic = document.documentElement.lang === 'ar';
      const label = arabic ? 'مسودة' : 'Draft';
      const reading = draftReadingView(draft);
      return '<section class="writing-draft" aria-label="' + label + '"><header>' +
        '<span class="writing-draft-label">' + icon('document') + label + '</span>' +
        '<div class="writing-draft-actions"><button type="button" class="writing-draft-edit" aria-expanded="false">' +
        icon('edit') + '<span>' + (arabic ? 'تعديل' : 'Edit') + '</span></button>' +
        '<button type="button" class="writing-draft-copy">' + icon('copy') + '<span>' + (arabic ? 'نسخ' : 'Copy') + '</span></button></div></header>' +
        '<div class="writing-draft-paper" dir="auto"><p class="writing-draft-title"' + (reading.title ? '' : ' hidden') + '>' +
        escape(reading.title) + '</p><div class="writing-draft-body">' + escape(reading.body) + '</div></div>' +
        '<textarea hidden aria-label="' + label + '" dir="auto" rows="' + Math.min(12, Math.max(5, draft.split('\n').length + 1)) + '">' +
        escape(draft) + '</textarea><small aria-live="polite"></small></section>' +
        (end ? renderProse(part.slice(end.index + end[0].length)) : '');
    }).join('');
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('.writing-draft-copy, .writing-draft-edit');
    if (!button) return;
    const draft = button.closest('.writing-draft');
    const field = draft.querySelector('textarea');
    const status = draft.querySelector('small');
    const arabic = document.documentElement.lang === 'ar';
    const paper = draft.querySelector('.writing-draft-paper');
    const edit = draft.querySelector('.writing-draft-edit');
    function setEditing(active) {
      field.hidden = !active;
      paper.hidden = active;
      edit.setAttribute('aria-expanded', String(active));
      const label = active ? (arabic ? 'تم' : 'Done') : (arabic ? 'تعديل' : 'Edit');
      edit.innerHTML = icon(active ? 'done' : 'edit') + '<span>' + label + '</span>';
      if (active) field.focus();
      else {
        const reading = draftReadingView(field.value);
        const title = paper.querySelector('.writing-draft-title');
        title.textContent = reading.title;
        title.hidden = !reading.title;
        paper.querySelector('.writing-draft-body').textContent = reading.body;
        edit.focus();
      }
    }
    if(button===edit){
      status.textContent = '';
      setEditing(field.hidden);
      return;
    }
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = arabic?'تم النسخ':'Copied';
    } catch {
      setEditing(true);
      field.select();
      status.textContent = arabic?'تم تحديد النص للنسخ':'Text selected for copying';
    }
  });

  window.WritingDrafts = {instruction,render};
})();
