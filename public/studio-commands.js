(() => {
  const input = document.getElementById('input');
  const menu = document.getElementById('studioCommands');
  if (!input || !menu) return;
  const tools = [
    ['search', 'Search the web', () => {
      if (!window.studioSearchEnabled) document.getElementById('studioWebSearch')?.click();
    }],
    ...['presentation','document','image','video','code','media'].map((name,i) =>
      [name, ['Build a slide deck','Write a Word document or PDF','Generate an image','Create a video','Build a game or app','Find photos'][i],
       () => selectTool(name === 'media' ? 'search' : name)])
  ];
  let selected = 0;
  let matches = [];
  function token() {
    const end = input.selectionStart;
    const match = input.value.slice(0,end).match(/(?:^|\s)@([a-z]*)$/i);
    return match && {start:end-match[1].length-1,end,query:match[1].toLowerCase()};
  }
  function hide() {
    menu.hidden = true;
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
  }
  function apply(tool, start, end) {
    input.setRangeText('',start,end,'start');
    tool[2]();
    hide();
    input.focus();
    autoSize();
  }
  function highlight() {
    Array.from(menu.children).forEach((button,i) => button.setAttribute('aria-selected',String(i===selected)));
    input.setAttribute('aria-activedescendant','studio-command-'+selected);
    menu.children[selected]?.scrollIntoView({block:'nearest'});
  }
  function refresh() {
    const active = token();
    matches = active ? tools.filter(([name]) => name.startsWith(active.query)) : [];
    if (!matches.length) return hide();
    document.getElementById('plusMenu').classList.remove('open');
    menu.replaceChildren();
    matches.forEach((tool,i) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = 'studio-command-'+i;
      button.setAttribute('role','option');
      button.textContent = '@'+tool[0]+'  ·  '+tool[1];
      button.onmousedown = e => e.preventDefault();
      button.onclick = () => apply(tool,active.start,active.end);
      menu.append(button);
    });
    menu.hidden = false;
    selected = 0;
    input.setAttribute('aria-expanded','true');
    highlight();
  }
  menu.setAttribute('role','listbox');
  input.setAttribute('aria-controls',menu.id);
  input.setAttribute('aria-autocomplete','list');
  input.addEventListener('input',refresh);
  input.addEventListener('click',refresh);
  input.addEventListener('keydown',e => {
    if (menu.hidden || e.isComposing) return;
    if (!['ArrowDown','ArrowUp','Enter','Tab','Escape'].includes(e.key)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key==='Escape') return hide();
    if (e.key==='Enter'||e.key==='Tab') return menu.children[selected]?.click();
    selected=(selected+(e.key==='ArrowDown'?1:-1)+matches.length)%matches.length;
    highlight();
  },true);
  document.addEventListener('pointerdown',e => {if(e.target!==input&&!menu.contains(e.target))hide()});
  window.consumeStudioCommand = () => {
    const match=input.value.match(/^\s*@([a-z]+)(?:\s+|$)/i);
    const tool=match && tools.find(([name])=>name===match[1].toLowerCase());
    if(tool) apply(tool,0,match[0].length);
    hide();
  };
})();
