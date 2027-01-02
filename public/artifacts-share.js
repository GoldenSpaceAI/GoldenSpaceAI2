'use strict';
// The public page behind a share link (documents, slides and 3D models).
(async function () {
    const box = document.getElementById('view');
    const nav = document.querySelector('header nav');
    try {
        const response = await fetch('/a/' + box.dataset.share + '/data');
        if (!response.ok) throw new Error('unavailable');
        const data = await response.json();
        window.GoldenoView.create(box, data.type).update(data.content, false);
        const add = (label, handler) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.addEventListener('click', handler);
            nav.prepend(button);
        };
        if (data.type !== 'model3d') {
            add('Print or save PDF', () => window.print());
            return;
        }
        const download = extension => {
            const shapes = window.GoldenoCore.scene(data.content).shapes;
            const bytes = extension === 'stl' ? window.GoldenoCore.toSTL(shapes) : window.GoldenoCore.toGLB(shapes);
            const url = URL.createObjectURL(new Blob([bytes]));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'goldeno-model.' + extension;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
        };
        add('GLB', () => download('glb'));
        add('STL', () => download('stl'));
    } catch (_) {
        box.textContent = 'This could not be opened. Please reload the page.';
    }
})();
