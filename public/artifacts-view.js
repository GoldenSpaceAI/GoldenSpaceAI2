'use strict';
// Draws an artifact while it is being written (with the AI cursor) and once it is finished.
// Used by the Studio panel and by the public share page.
(function (root) {
    const Core = root.GoldenoCore;
    const MARK = '\u0001';

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function caret() {
        const node = el('span', 'ga-caret');
        node.setAttribute('aria-hidden', 'true');
        node.append(el('b', '', 'GoldenoAI'));
        return node;
    }

    // **bold**, `code` and the cursor, always as text nodes so nothing the AI writes becomes markup.
    function inline(node, text) {
        for (const part of String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|\u0001)/)) {
            if (!part) continue;
            if (part === MARK) node.append(caret());
            else if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) { const strong = el('strong'); inline(strong, part.slice(2, -2)); node.append(strong); }
            else if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) { const code = el('code'); inline(code, part.slice(1, -1)); node.append(code); }
            else node.append(document.createTextNode(part.replace(/\*\*/g, '')));
        }
        return node;
    }

    // Replace only the pieces that changed, so long documents stay smooth while typing.
    function sync(parent, items, build) {
        items.forEach((item, index) => {
            const key = JSON.stringify(item);
            const old = parent.children[index];
            if (old && old.dataset.key === key) return;
            const node = build(item, index);
            node.dataset.key = key;
            if (old) parent.replaceChild(node, old);
            else parent.append(node);
        });
        while (parent.children.length > items.length) parent.lastChild.remove();
    }

    function buildBlock(block) {
        if (block.k === 'table') {
            const table = el('table');
            block.rows.forEach((row, r) => {
                const line = table.insertRow();
                for (const cell of row) {
                    const box = el(r ? 'td' : 'th');
                    box.dir = 'auto';
                    line.append(inline(box, cell));
                }
            });
            const wrap = el('div', 'ga-table');
            wrap.append(table);
            return wrap;
        }
        if (block.k === 'code') return inline(el('pre'), block.t);
        const tag = { h1: 'h1', h2: 'h2', h3: 'h3', quote: 'blockquote' }[block.k] || (block.k === 'li' || block.k === 'num' ? 'li' : 'p');
        const node = el(tag, block.k === 'num' ? 'ga-num' : '');
        node.dir = 'auto';
        if (block.k === 'num') node.value = block.n;
        return inline(node, block.t);
    }

    function follow(scroller) {
        const mark = scroller.querySelector('.ga-caret');
        if (!mark) return;
        const box = scroller.getBoundingClientRect(), at = mark.getBoundingClientRect();
        if (at.bottom > box.bottom - 60) scroller.scrollTop += at.bottom - box.bottom + 140;
        else if (at.top < box.top + 20) scroller.scrollTop -= box.top - at.top + 140;
    }

    function documentView(container) {
        const scroller = el('div', 'ga-scroll'), page = el('article', 'ga-page');
        scroller.append(page);
        container.append(scroller);
        return {
            update(body, typing) {
                sync(page, Core.docBlocks(body), buildBlock);
                if (typing) follow(scroller);
            }
        };
    }

    function presentationView(container) {
        const scroller = el('div', 'ga-scroll'), deck = el('div', 'ga-deck');
        scroller.append(deck);
        container.append(scroller);
        return {
            update(body, typing) {
                sync(deck, Core.slides(body), (slide, index) => {
                    const card = el('section', 'ga-slide' + (slide.cover || index === 0 ? ' ga-cover' : ''));
                    card.append(el('small', 'ga-slide-number', String(index + 1)));
                    const title = inline(el('h2'), slide.title);
                    title.dir = 'auto';
                    card.append(title);
                    if (slide.quote) { const quote = inline(el('blockquote'), slide.quote); quote.dir = 'auto'; card.append(quote); }
                    if (slide.stat) card.append(el('p', 'ga-stat', slide.stat));
                    for (const text of slide.text) { const p = inline(el('p'), text); p.dir = 'auto'; card.append(p); }
                    if (slide.bullets.length) {
                        const list = el('ul');
                        for (const bullet of slide.bullets) { const item = inline(el('li'), bullet); item.dir = 'auto'; list.append(item); }
                        card.append(list);
                    }
                    if (slide.columns.length) {
                        const columns = el('div', 'ga-columns');
                        for (const column of slide.columns) {
                            const box = el('div'), list = el('ul'), name = inline(el('h3'), column.title);
                            name.dir = 'auto';
                            for (const bullet of column.bullets) { const item = inline(el('li'), bullet); item.dir = 'auto'; list.append(item); }
                            box.append(name, list);
                            columns.append(box);
                        }
                        card.append(columns);
                    }
                    return card;
                });
                if (typing) follow(scroller);
            }
        };
    }

    /* ---------- 3D ---------- */

    const VERTEX = 'attribute vec3 p;attribute vec3 n;uniform mat4 m;varying vec3 vn;void main(){vn=n;gl_Position=m*vec4(p,1.0);}';
    const FRAGMENT = 'precision mediump float;uniform vec3 color;uniform float glow;varying vec3 vn;void main(){vec3 n=normalize(vn);' +
        'float d=max(dot(n,normalize(vec3(.35,-.55,.75))),0.0),f=max(dot(n,normalize(vec3(-.6,.4,.2))),0.0);' +
        'gl_FragColor=vec4(color*(.34+.58*d+.22*f)+glow*vec3(.35,.28,.08),1.0);}';

    const LINE_VERTEX = 'attribute vec3 q;attribute vec4 c;uniform mat4 m;varying vec4 vc;void main(){vc=c;gl_Position=m*vec4(q,1.0);}';
    const LINE_FRAGMENT = 'precision mediump float;varying vec4 vc;void main(){gl_FragColor=vec4(vc.rgb*vc.a,vc.a);}';
    const AXES = [[.95, .42, .36], [.45, .82, .45], [.45, .65, 1]];

    function multiply(a, b) {
        const out = new Float32Array(16);
        for (let column = 0; column < 4; column++) {
            for (let row = 0; row < 4; row++) {
                let sum = 0;
                for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[column * 4 + k];
                out[column * 4 + row] = sum;
            }
        }
        return out;
    }

    function sceneView(container) {
        const wrap = el('div', 'ga-3d'), canvas = el('canvas'), pointer = el('div', 'ga-pointer'), steps = el('ol', 'ga-steps');
        pointer.append(el('b', '', 'GoldenoAI'), el('span'));
        pointer.hidden = true;
        const ticks = el('div', 'ga-ticks'), caption = el('div', 'ga-size');
        caption.hidden = true;
        wrap.append(canvas, ticks, pointer, caption);
        container.append(wrap, steps);
        const gl = canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: true });
        if (!gl) {
            wrap.append(el('p', 'ga-note', '3D preview is not available in this browser. You can still download the file.'));
            return { update(body) { listSteps(Core.scene(body).shapes); }, destroy() {} };
        }
        function compile(vertex, fragment) {
            const made = gl.createProgram();
            for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
                const shader = gl.createShader(type);
                gl.shaderSource(shader, source);
                gl.compileShader(shader);
                gl.attachShader(made, shader);
            }
            gl.linkProgram(made);
            return made;
        }
        const program = compile(VERTEX, FRAGMENT), lineProgram = compile(LINE_VERTEX, LINE_FRAGMENT);
        const lineAt = { q: gl.getAttribLocation(lineProgram, 'q'), c: gl.getAttribLocation(lineProgram, 'c'), m: gl.getUniformLocation(lineProgram, 'm') };
        const graph = { buffer: gl.createBuffer(), count: 0, labels: [] };
        const at = { p: gl.getAttribLocation(program, 'p'), n: gl.getAttribLocation(program, 'n') };
        const uniform = { m: gl.getUniformLocation(program, 'm'), color: gl.getUniformLocation(program, 'color'), glow: gl.getUniformLocation(program, 'glow') };
        gl.enable(gl.DEPTH_TEST);

        const meshes = [];
        const camera = { angle: -.75, tilt: .42, zoom: 1, center: [0, 0, 0], radius: 100 };
        let shapes = [], frame = 0, dead = false, touched = 0, building = false, bornAt = 0;

        function add(shape) {
            const t = Core.mesh(shape), data = new Float32Array(t.length * 2);
            for (let i = 0; i < t.length; i += 9) {
                const n = Core.normal(t, i);
                for (let k = 0; k < 9; k += 3) {
                    data.set([t[i + k], t[i + k + 1], t[i + k + 2]], (i + k) * 2);
                    data.set(n, (i + k) * 2 + 3);
                }
            }
            const buffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
            let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
            for (let i = 0; i < t.length; i++) {
                min[i % 3] = Math.min(min[i % 3], t[i]);
                max[i % 3] = Math.max(max[i % 3], t[i]);
            }
            meshes.push({ buffer, count: t.length / 3, min, max, rgb: [1, 3, 5].map(x => parseInt(shape.color.slice(x, x + 2), 16) / 255) });
        }

        function listSteps(list) {
            sync(steps, list.map(shape => [shape.name, shape.color]), item => {
                const row = el('li'), dot = el('i');
                dot.style.background = item[1];
                row.append(dot, document.createTextNode(item[0]));
                return row;
            });
        }

        // A grid floor under the lowest part, with a measured line for width, depth and height.
        function layGraph(min, max) {
            const { step, unit, marks, caption: size } = Core.ruler(min, max), floor = min[2] - step * .004;
            const corner = [min[0] - step, min[1] - step], middle = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
            const reach = Math.max(max[0] - min[0], max[1] - min[1], (max[2] - min[2]) * .7) / 2 + step * 5, data = [];
            const line = (a, b, rgb, from, to) => data.push(...a, ...rgb, from, ...b, ...rgb, to);
            const fade = (x, y) => Math.max(0, 1 - Math.hypot(x - middle[0], y - middle[1]) / reach);
            const range = k => [Math.floor((middle[k] - reach - min[k]) / step), Math.ceil((middle[k] + reach - min[k]) / step)];
            const [x0, x1] = range(0), [y0, y1] = range(1), pale = [.93, .86, .68];
            for (let i = x0; i <= x1; i++) {
                for (let j = y0; j <= y1; j++) {
                    const x = min[0] + i * step, y = min[1] + j * step, here = fade(x, y);
                    if (i < x1) line([x, y, floor], [x + step, y, floor], pale, here * .5, fade(x + step, y) * .5);
                    if (j < y1) line([x, y, floor], [x, y + step, floor], pale, here * .5, fade(x, y + step) * .5);
                }
            }
            graph.labels = [];
            ticks.replaceChildren();
            marks.forEach((list, k) => {
                const point = value => k === 2 ? [corner[0], corner[1], min[2] + value] : k ? [corner[0], min[1] + value, min[2]] : [min[0] + value, corner[1], min[2]];
                line([corner[0], corner[1], min[2]], point(list[list.length - 1].at), AXES[k], .95, .95);
                list.forEach((mark, index) => {
                    const at = point(mark.at), end = at.slice();
                    end[k === 1 ? 0 : 1] -= step * .18;
                    line(at, end, AXES[k], .95, .95);
                    const node = el('span', '', mark.text + (index === list.length - 1 ? ' ' + unit : ''));
                    node.style.color = 'rgb(' + AXES[k].map(v => Math.round(v * 255)).join(',') + ')';
                    end[k === 1 ? 0 : 1] -= step * .2;
                    graph.labels.push({ node, at: end });
                    ticks.append(node);
                });
            });
            caption.textContent = size;
            caption.hidden = false;
            gl.bindBuffer(gl.ARRAY_BUFFER, graph.buffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
            graph.count = data.length / 7;
        }

        function drawGraph(m) {
            if (!graph.count) return;
            gl.useProgram(lineProgram);
            gl.uniformMatrix4fv(lineAt.m, false, m);
            gl.bindBuffer(gl.ARRAY_BUFFER, graph.buffer);
            gl.enableVertexAttribArray(lineAt.q);
            gl.enableVertexAttribArray(lineAt.c);
            gl.vertexAttribPointer(lineAt.q, 3, gl.FLOAT, false, 28, 0);
            gl.vertexAttribPointer(lineAt.c, 4, gl.FLOAT, false, 28, 12);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.depthMask(false);
            gl.drawArrays(gl.LINES, 0, graph.count);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
            for (const label of graph.labels) {
                const [x, y, w] = project(m, label.at);
                label.node.style.transform = w > 0 ? 'translate(' + x + 'px,' + y + 'px) translate(-50%,-50%)' : 'translate(-999px,0)';
            }
        }

        function project(m, p) {
            const clip = [0, 1, 3].map(row => m[row] * p[0] + m[4 + row] * p[1] + m[8 + row] * p[2] + m[12 + row]);
            return [(clip[0] / clip[2] + 1) / 2 * wrap.clientWidth, (1 - clip[1] / clip[2]) / 2 * wrap.clientHeight, clip[2]];
        }

        function frameModel() {
            if (!meshes.length) {
                graph.count = 0;
                ticks.replaceChildren();
                caption.hidden = true;
                return;
            }
            const min = [0, 1, 2].map(k => Math.min(...meshes.map(m => m.min[k]))), max = [0, 1, 2].map(k => Math.max(...meshes.map(m => m.max[k])));
            layGraph(min, max);
            camera.target = [0, 1, 2].map(k => (min[k] + max[k]) / 2);
            camera.size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 * 1.15 || 1;
            if (meshes.length === 1) { camera.center = camera.target.slice(); camera.radius = camera.size * 1.6; }
        }

        function matrix() {
            const aspect = canvas.width / canvas.height || 1, fov = .7;
            const distance = camera.radius / Math.sin(fov / 2) * camera.zoom * (aspect < 1 ? 1 / aspect : 1);
            const c = Math.cos(camera.angle), s = Math.sin(camera.angle), ct = Math.cos(camera.tilt), st = Math.sin(camera.tilt);
            // Camera axes: right, up, and towards the viewer (Z is up in the model).
            const right = [c, -s, 0], back = [-s * ct, -c * ct, st], up = [s * st, c * st, ct];
            const eye = camera.center.map((value, k) => value + back[k] * distance);
            const view = new Float32Array([right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0,
                -right.reduce((sum, v, k) => sum + v * eye[k], 0), -up.reduce((sum, v, k) => sum + v * eye[k], 0), -back.reduce((sum, v, k) => sum + v * eye[k], 0), 1]);
            const near = Math.max(distance - camera.radius * 6, distance / 100), far = distance + camera.radius * 12, f = 1 / Math.tan(fov / 2);
            const projection = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
            return multiply(projection, view);
        }

        function draw(now) {
            if (dead) return;
            frame = requestAnimationFrame(draw);
            if (!wrap.clientWidth) return;
            const ratio = Math.min(2, root.devicePixelRatio || 1);
            const width = Math.round(wrap.clientWidth * ratio), height = Math.round(wrap.clientHeight * ratio);
            if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
            if (camera.target) {
                camera.center = camera.center.map((value, k) => value + (camera.target[k] - value) * .08);
                camera.radius += (camera.size - camera.radius) * .08;
            }
            if (now - touched > 3000 && !root.matchMedia?.('(prefers-reduced-motion: reduce)').matches) camera.angle += .0035;
            gl.viewport(0, 0, width, height);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            const m = matrix();
            gl.useProgram(program);
            gl.uniformMatrix4fv(uniform.m, false, m);
            meshes.forEach((mesh, index) => {
                gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
                gl.enableVertexAttribArray(at.p);
                gl.enableVertexAttribArray(at.n);
                gl.vertexAttribPointer(at.p, 3, gl.FLOAT, false, 24, 0);
                gl.vertexAttribPointer(at.n, 3, gl.FLOAT, false, 24, 12);
                gl.uniform3fv(uniform.color, mesh.rgb);
                gl.uniform1f(uniform.glow, building && index === meshes.length - 1 ? Math.max(0, 1 - (now - bornAt) / 900) : 0);
                gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
            });
            drawGraph(m);
            const newest = meshes[meshes.length - 1];
            pointer.hidden = !building || !newest;
            if (pointer.hidden) return;
            const p = [0, 1, 2].map(k => k === 2 ? newest.max[k] : (newest.min[k] + newest.max[k]) / 2);
            const spot = project(m, p);
            const x = Math.max(4, Math.min(wrap.clientWidth - 130, spot[0])), y = Math.max(4, Math.min(wrap.clientHeight - 60, spot[1]));
            pointer.style.transform = 'translate(' + x + 'px,' + y + 'px)';
            pointer.lastChild.textContent = shapes[shapes.length - 1].name;
        }

        let drag = null;
        const pinch = new Map();
        canvas.addEventListener('pointerdown', event => { drag = event; pinch.set(event.pointerId, event); canvas.setPointerCapture(event.pointerId); });
        canvas.addEventListener('pointermove', event => {
            if (!pinch.has(event.pointerId)) return;
            touched = performance.now();
            const before = [...pinch.values()];
            pinch.set(event.pointerId, event);
            if (pinch.size === 2) {
                const spread = list => Math.hypot(list[0].clientX - list[1].clientX, list[0].clientY - list[1].clientY) || 1;
                camera.zoom = Math.max(.35, Math.min(3, camera.zoom * spread(before) / spread([...pinch.values()])));
            } else if (drag) {
                camera.angle += (event.clientX - drag.clientX) * .01;
                camera.tilt = Math.max(-1.5, Math.min(1.5, camera.tilt + (event.clientY - drag.clientY) * .01));
                drag = event;
            }
        });
        const release = event => { pinch.delete(event.pointerId); drag = null; };
        canvas.addEventListener('pointerup', release);
        canvas.addEventListener('pointercancel', release);
        canvas.addEventListener('wheel', event => {
            event.preventDefault();
            touched = performance.now();
            camera.zoom = Math.max(.35, Math.min(3, camera.zoom * (event.deltaY > 0 ? 1.08 : .92)));
        }, { passive: false });
        frame = requestAnimationFrame(draw);

        return {
            update(body, typing) {
                building = !!typing;
                const next = Core.scene(body).shapes;
                let same = 0;
                while (same < shapes.length && same < next.length && JSON.stringify(shapes[same]) === JSON.stringify(next[same])) same++;
                if (same === shapes.length && same === next.length) return;
                while (meshes.length > same) gl.deleteBuffer(meshes.pop().buffer);
                for (let i = same; i < next.length; i++) add(next[i]);
                if (next.length > shapes.length) bornAt = performance.now();
                shapes = next;
                listSteps(shapes);
                if (typing) steps.scrollTop = steps.scrollHeight;
                frameModel();
            },
            destroy() {
                dead = true;
                cancelAnimationFrame(frame);
                gl.getExtension('WEBGL_lose_context')?.loseContext();
            }
        };
    }

    /* ---------- designs, cards, animations and apps ---------- */

    // The preview never gets the parent page, cookies or the internet.
    function framed(html) {
        const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
        return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + html.replace(/<!doctype[^>]*>/i, '');
    }

    function htmlView(container) {
        const wrap = el('div', 'ga-html'), frameBox = el('div', 'ga-frame'), code = el('pre', 'ga-code');
        const bar = el('div', 'ga-tabs');
        const previewTab = el('button', 'active', 'Preview'), codeTab = el('button', '', 'Code');
        previewTab.type = codeTab.type = 'button';
        bar.append(previewTab, codeTab);
        code.dir = 'ltr';
        wrap.append(bar, frameBox, code);
        container.append(wrap);
        let frame = null, drawn = '', last = 0, showCode = false;
        const choose = value => {
            showCode = value;
            codeTab.classList.toggle('active', value);
            previewTab.classList.toggle('active', !value);
            wrap.classList.toggle('ga-show-code', value);
        };
        previewTab.addEventListener('click', () => choose(false));
        codeTab.addEventListener('click', () => choose(true));

        function preview(html, run) {
            const next = el('iframe');
            next.title = 'Preview';
            next.referrerPolicy = 'no-referrer';
            // Scripts only run once the page is complete.
            next.setAttribute('sandbox', run ? 'allow-scripts' : '');
            next.srcdoc = framed(html);
            const old = frame;
            frame = next;
            next.style.opacity = old ? '0' : '1';
            frameBox.append(next);
            // Keep the old picture up until the new one is ready, so it does not blink while building.
            const swap = () => { next.style.opacity = '1'; [...frameBox.children].forEach(child => { if (child !== next && child === old) child.remove(); }); };
            next.addEventListener('load', swap);
            setTimeout(() => { while (frameBox.children.length > 1 && frameBox.firstChild !== frame) frameBox.firstChild.remove(); frame.style.opacity = '1'; }, 600);
        }

        return {
            update(body, typing) {
                wrap.classList.toggle('ga-building', !!typing);
                const clean = body.replace(MARK, '');
                if (typing) {
                    const at = body.indexOf(MARK);
                    const head = body.slice(Math.max(0, at - 1400), at < 0 ? body.length : at);
                    code.replaceChildren(document.createTextNode(head), caret());
                    code.scrollTop = code.scrollHeight;
                    const now = Date.now();
                    if (now - last > 900 && /<body[\s>]/i.test(clean)) { last = now; preview(clean, false); }
                } else if (clean !== drawn) {
                    drawn = clean;
                    code.textContent = clean;
                    preview(clean, true);
                }
            },
            restart() { if (drawn) preview(drawn, true); }
        };
    }

    /* ---------- photos, videos, 3D files ---------- */

    function mediaView(container, type, url) {
        const wrap = el('div', 'ga-media');
        let node;
        if (type === 'image') {
            node = el('img');
            node.alt = 'Generated picture';
            node.referrerPolicy = 'no-referrer';
        } else if (type === 'video') {
            node = el('video');
            node.controls = node.autoplay = node.loop = node.muted = true;
            node.playsInline = true;
        } else {
            node = el('model-viewer');
            node.setAttribute('camera-controls', '');
            node.setAttribute('auto-rotate', '');
            node.setAttribute('touch-action', 'pan-y');
            if (!root.customElements.get('model-viewer') && !document.querySelector('script[data-ga-model-viewer]')) {
                const script = el('script');
                script.type = 'module';
                script.dataset.gaModelViewer = '1';
                script.src = 'https://ajax.googleapis.com/ajax/libs/model-viewer/4.4.0/model-viewer.min.js';
                document.head.append(script);
            }
        }
        node.setAttribute('src', url);
        wrap.append(node);
        container.append(wrap);
        return { update() {} };
    }

    function create(container, type, mediaUrl) {
        container.replaceChildren();
        container.className = 'ga-stage ga-type-' + type;
        const make = { document: documentView, presentation: presentationView, model3d: sceneView, html: htmlView }[type];
        const view = make ? make(container) : mediaView(container, type, mediaUrl);
        return { type, update: (body, typing) => view.update(body || '', typing), restart: () => view.restart?.(), destroy: () => view.destroy?.() };
    }

    root.GoldenoView = { create, MARK, el };
})(this);
