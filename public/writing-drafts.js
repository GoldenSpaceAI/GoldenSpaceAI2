(() => {
  const instruction = '\n\nWhen the user requests a draft or revision of text they can use directly (email, reply, essay, post, letter, script, or similar), put only the finished wording between [[DRAFT]] and [[/DRAFT]] on their own lines. Use plain text inside, including a subject line when useful. Keep any explanation outside. Do not use these markers for ordinary answers, code, or structured artifacts.';
  const escape = text => text.replace(/[&<>"']/g, char => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  })[char]);

  function render(text, renderProse, streaming = false) {
    const parts = String(text ?? '').split(/(?:^|\n)[ \t]*\[\[DRAFT\]\][ \t]*\r?\n/i);
    if (parts.length === 1) return renderProse(text);
    return renderProse(parts.shift()) + parts.map(part => {
      const end = /(?:^|\n)[ \t]*\[\[\/DRAFT\]\][ \t]*(?:\r?\n|$)/i.exec(part);
      const draft = (end ? part.slice(0,end.index) : part).trim();
      if (streaming) return '<div class="writing-draft">' + renderProse(draft) + '</div>' +
        (end ? renderProse(part.slice(end.index + end[0].length)) : '');
      const arabic = document.documentElement.lang === 'ar';
      const label = arabic ? 'مسودة' : 'Draft';
      const subject = /^(?:Subject|الموضوع)\s*:\s*(.+)/i.exec(draft)?.[1];
      return '<section class="writing-draft"><header><div><strong>'+label+'</strong>' +
        ('<span class="writing-draft-subject"'+(subject?'':' hidden')+'>'+escape(subject||'')+'</span>') + '</div>' +
        '<div class="writing-draft-actions"><button type="button" class="writing-draft-edit">'+(arabic?'تعديل':'Edit')+'</button>' +
        '<button type="button" class="writing-draft-copy">'+(arabic?'نسخ':'Copy')+'</button></div></header>' +
        '<div class="writing-draft-paper" dir="auto">'+escape(draft)+'</div>' +
        '<textarea hidden aria-label="'+label+'" dir="auto" rows="'+Math.min(12,Math.max(5,draft.split('\n').length+1))+'">'+escape(draft)+'</textarea>' +
        '<small aria-live="polite"></small></section>' + (end ? renderProse(part.slice(end.index + end[0].length)) : '');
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
      edit.textContent = active ? (arabic?'تم':'Done') : (arabic?'تعديل':'Edit');
      if(active) field.focus();
      else {
        paper.textContent = field.value;
        const subject = draft.querySelector('.writing-draft-subject');
        subject.textContent = /^(?:Subject|الموضوع)\s*:\s*(.+)/i.exec(field.value)?.[1] || '';
        subject.hidden = !subject.textContent;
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
