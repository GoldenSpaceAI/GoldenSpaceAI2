'use strict';
// Pure logic shared by the Studio panel, the public share page, the server and the tests:
// reading the AI's artifact block, turning it into documents, slides and 3D shapes, and exporting them.
(function (root) {
    const TYPES = ['document', 'presentation', 'model3d', 'html'];
    const CLOSE = '</goldeno-artifact>';

    // The reply looks like: one sentence, <goldeno-artifact type="..." title="...">body</goldeno-artifact>.
    // Works on a reply that is still streaming, so half-written tags never show in the chat.
    function parseStream(text) {
        const source = String(text || '');
        const open = /<goldeno-artifact\b([^>]*)>/i.exec(source);
        if (!open) {
            const tag = source.lastIndexOf('<');
            const tail = tag < 0 ? '' : source.slice(tag).toLowerCase();
            const partial = tail && ('<goldeno-artifact'.startsWith(tail) || tail.startsWith('<goldeno-artifact'));
            return { found: false, before: partial ? source.slice(0, tag) : source, body: '', after: '', complete: false };
        }
        const attr = name => (new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(open[1]) || [])[1] || '';
        let body = source.slice(open.index + open[0].length);
        let after = '';
        const end = body.toLowerCase().indexOf(CLOSE);
        if (end >= 0) {
            after = body.slice(end + CLOSE.length);
            body = body.slice(0, end);
        } else {
            const tag = body.lastIndexOf('<');
            if (tag >= 0 && CLOSE.startsWith(body.slice(tag).toLowerCase())) body = body.slice(0, tag);
        }
        return {
            found: true, complete: end >= 0, before: source.slice(0, open.index), after,
            type: attr('type').toLowerCase(), title: attr('title').trim().slice(0, 110),
            body: body.replace(/^\r?\n/, '').replace(/\r?\n\s*$/, '')
        };
    }

    const SHAPE = /^[ \t]*(?:box|cube|cylinder|cone|sphere|ball)[ \t]+"[^"\n]*"[ \t]+(?:pos|size)[ \t]*=/im;

    const KINDS = ['box', 'cube', 'cylinder', 'cone', 'sphere', 'ball'];

    // The end of a chat text that is, or may turn into, the start of a shape list: an open code block, notes, half a shape line.
    function withoutTail(text) {
        const lines = text.split('\n'), isFence = line => /^[ \t]*`{1,3}/.test(line);
        let end = lines.length;
        const last = lines[end - 1].trim().toLowerCase();
        const halfFence = /^`{1,3}\w*$/.test(last) && lines.filter(isFence).length % 2 === 1;
        if (last && (halfFence || KINDS.some(kind => kind.startsWith(last) || last.startsWith(kind + ' "')))) end--;
        let cut = end;
        while (cut > 0 && (!lines[cut - 1].trim() || /^[ \t]*#/.test(lines[cut - 1]))) cut--;
        if (cut > 0 && /^[ \t]*```/.test(lines[cut - 1]) && lines.slice(0, cut).filter(isFence).length % 2) cut--;
        else if (!lines.slice(cut, end).some(line => line.trim())) cut = end;
        return cut === lines.length ? text : lines.slice(0, cut).join('\n');
    }

    // parseStream, and also work that was written without its tags: shape lines or a page, often in a code block.
    function parseWork(text, type) {
        const parsed = parseStream(text);
        if (parsed.found || (type !== 'model3d' && type !== 'html')) return parsed;
        const source = String(text || '');
        const start = (type === 'model3d' ? SHAPE : /<!doctype\s+html|<html[\s>]/i).exec(source);
        if (!start) return type === 'model3d' ? { ...parsed, before: withoutTail(parsed.before) } : parsed;
        const before = withoutTail(source.slice(0, start.index));
        const rest = source.slice(start.index), fence = rest.search(/\n[ \t]*```/);
        let body = fence < 0 ? rest : rest.slice(0, fence), after = fence < 0 ? '' : rest.slice(fence).replace(/^\n[ \t]*```[^\n]*\n?/, '');
        if (type === 'model3d') {
            const lines = body.split('\n'), stray = lines.findIndex((line, i) => i < lines.length - 1 && line.trim() && !/^[ \t]*#/.test(line) && !SHAPE.test(line));
            if (stray > 0) { after = lines.slice(stray).join('\n') + '\n' + after; body = lines.slice(0, stray).join('\n'); }
            // The same list can come in several blocks.
            const more = after && parseWork(after, type);
            if (more && more.found) { body += '\n' + more.body; after = [more.before, more.after].filter(part => part.trim()).join('\n'); }
        }
        return { found: true, implied: true, complete: fence >= 0, before, after, type, title: '', body: body.replace(/\r?\n\s*$/, '') };
    }

    // Only some shapes came back: put them into the model instead of losing the rest of it.
    function patchScene(oldBody, part) {
        const count = body => scene(body).shapes.length, name = line => (/^[ \t]*[a-z]+[ \t]+"([^"]*)"/i.exec(line) || [])[1];
        if (count(part) >= count(oldBody) * .6) return part;
        const lines = String(oldBody).split('\n');
        for (const line of String(part).split('\n')) {
            if (!SHAPE.test(line)) continue;
            const at = lines.findIndex(old => SHAPE.test(old) && name(old) === name(line));
            if (at >= 0) lines[at] = line; else lines.push(line);
        }
        return lines.join('\n');
    }

    // A model sometimes answers without the tags. Keep its work instead of losing it.
    function recover(text, type) {
        let body = String(text || '').trim();
        if (type === 'html') {
            const start = body.search(/<!doctype\s+html|<html[\s>]|<svg[\s>]/i);
            if (start < 0) return '';
            return body.slice(start).replace(/\n?```[\s\S]*$/, '');
        }
        body = body.replace(/^```[\w-]*\n/, '').replace(/\n```\s*$/, '');
        if (type === 'model3d') return scene(body).shapes.length ? body : '';
        return /^#{1,3}\s|^[-*]\s/m.test(body) ? body : '';
    }

    function titleFrom(type, body) {
        if (type === 'html') return ((/<title[^>]*>([^<]*)<\/title>/i.exec(body) || [])[1] || '').trim().slice(0, 110);
        const line = String(body || '').split('\n').find(item => /^#{1,3}\s+\S/.test(item));
        return line ? line.replace(/^#+\s+/, '').replace(/\*/g, '').trim().slice(0, 110) : '';
    }

    function docBlocks(body) {
        const blocks = [];
        let code = null, table = null;
        for (const raw of String(body || '').split('\n')) {
            const line = raw.trimEnd();
            if (code) {
                if (/^\s*```/.test(line)) code = null;
                else code.t += (code.t ? '\n' : '') + raw;
                continue;
            }
            if (/^\s*\|.*\|?\s*$/.test(line) && line.trim().startsWith('|')) {
                if (/^\s*\|[\s:|-]+\|?\s*$/.test(line)) continue;
                if (!table) { table = { k: 'table', t: '', rows: [] }; blocks.push(table); }
                table.rows.push(line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()));
                table.t += line + '\n';
                continue;
            }
            table = null;
            let match;
            if (!line.trim()) continue;
            if (/^\s*```/.test(line)) { code = { k: 'code', t: '' }; blocks.push(code); }
            else if ((match = /^(#{1,6})\s+(.*)$/.exec(line))) blocks.push({ k: 'h' + Math.min(3, match[1].length), t: match[2] });
            else if ((match = /^\s*[-*•]\s+(.*)$/.exec(line))) blocks.push({ k: 'li', t: match[1] });
            else if ((match = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) blocks.push({ k: 'num', t: match[2], n: Number(match[1]) });
            else if ((match = /^\s*>\s?(.*)$/.exec(line))) blocks.push({ k: 'quote', t: match[1] });
            else blocks.push({ k: 'p', t: line.trim() });
        }
        return blocks;
    }

    // "# " starts the cover slide and every "## " starts the next one.
    function slides(body) {
        const list = [];
        let slide = null;
        for (const block of docBlocks(body)) {
            if (block.k === 'h1' || block.k === 'h2' || !slide) {
                const heading = block.k === 'h1' || block.k === 'h2';
                slide = { title: heading ? block.t : '', cover: block.k === 'h1' && !list.length, bullets: [], text: [], columns: [], quote: '', stat: '' };
                list.push(slide);
                if (heading) continue;
            }
            const column = slide.columns[slide.columns.length - 1];
            if (block.k === 'h3') slide.columns.push({ title: block.t, bullets: [] });
            else if (block.k === 'li' || block.k === 'num') (column ? column.bullets : slide.bullets).push(block.t);
            else if (block.k === 'quote' && !slide.quote) slide.quote = block.t;
            else if (block.k === 'p' && !slide.stat && /^\*\*[^*\u0001]{1,14}\*\*$/.test(block.t) && /\d/.test(block.t)) slide.stat = block.t.replace(/\*/g, '');
            else if (block.k === 'table') slide.text.push(block.rows.map(row => row.join('  ·  ')).join('\n'));
            else slide.text.push(block.t);
        }
        return list;
    }

    // The shape the existing Word / PowerPoint / PDF export already understands.
    function exportable(type, title, body) {
        const plain = value => String(value || '').replace(/\*\*|__|`/g, '');
        let sections;
        if (type === 'presentation') {
            sections = slides(body).map((slide, index) => {
                const item = { title: plain(slide.title) || 'Slide ' + (index + 1), body: plain(slide.text.join('\n')), bullets: slide.bullets.map(plain) };
                const [left, right] = slide.columns;
                if (slide.cover) { item.layout = 'title'; item.subtitle = item.body; item.body = ''; }
                else if (slide.quote) {
                    const parts = /^([\s\S]*?)(?:\s+[—–-]\s+([^—–]+))?$/.exec(plain(slide.quote));
                    Object.assign(item, { layout: 'quote', quote: parts[1].replace(/^["“]|["”]$/g, ''), attribution: parts[2] || '' });
                } else if (slide.stat) Object.assign(item, { layout: 'stat', stat: slide.stat });
                else if (left && right) {
                    Object.assign(item, { layout: 'compare', leftTitle: plain(left.title), leftBullets: left.bullets.map(plain), rightTitle: plain(right.title), rightBullets: right.bullets.map(plain) });
                }
                // Anything the chosen layout has no place for still goes in as bullets.
                const extra = slide.columns.slice(item.layout === 'compare' ? 2 : 0);
                item.bullets.push(...extra.flatMap(part => [plain(part.title), ...part.bullets.map(plain)]));
                return item;
            });
        } else {
            sections = [];
            let section = null;
            for (const block of docBlocks(body)) {
                const heading = /^h[12]$/.test(block.k);
                // The export keeps 8 bullets and about 700 characters a section, so long parts continue in the next one.
                const text = block.k === 'table' ? block.rows.map(row => row.join('  ·  ')).join('\n') : block.t;
                const bullet = block.k === 'li' || block.k === 'num';
                if (heading || !section || (bullet && section.bullets.length >= 8) || (!bullet && section.body.length + text.length > 700)) {
                    section = { title: (heading ? plain(block.t) : section ? section.title : plain(title)) || 'Document', body: '', bullets: [] };
                    sections.push(section);
                    if (heading) continue;
                }
                if (bullet) section.bullets.push(plain(text));
                else section.body += (section.body ? '\n' : '') + plain(text);
            }
        }
        const kept = sections.filter(item => item.title || item.body || item.bullets.length);
        return { title: plain(title) || 'GoldenoAI', slides: kept.slice(0, 30), truncated: kept.length > 30 };
    }

    const DEFAULT_COLORS = ['#c9a227', '#7c6bd6', '#3f9d8f', '#d9674c', '#5b8def', '#b35c8f'];
    const ARITY = { box: 3, cylinder: 2, cone: 2, sphere: 1 };

    // One shape per line:  box "table top" pos=0,0,75 size=120,80,6 color=#a0703c rot=0,0,0
    function scene(body) {
        const shapes = [];
        let skipped = 0;
        const limit = value => Math.max(-100000, Math.min(100000, value));
        const numbers = (line, key, count) => {
            const match = new RegExp('\\b' + key + '\\s*=\\s*([-\\d.,eE+ ]+?)(?=\\s+[a-z]+\\s*=|\\s*$)', 'i').exec(line);
            if (!match) return null;
            const values = match[1].split(',').map(item => Number(item.trim()));
            return values.length >= count && values.slice(0, count).every(Number.isFinite) ? values.slice(0, count).map(limit) : null;
        };
        for (const raw of String(body || '').split('\n')) {
            const line = raw.trim();
            if (!line || /^(#|\/\/|```)/.test(line)) continue;
            const head = /^(box|cube|cylinder|cone|sphere|ball)\b\s*(?:"([^"]*)"|([^\s=]+(?=\s)))?/i.exec(line);
            if (!head) { skipped++; continue; }
            const kind = head[1].toLowerCase().replace('cube', 'box').replace('ball', 'sphere');
            const size = numbers(line, 'size', ARITY[kind]);
            if (!size || size.some(value => value <= 0) || shapes.length >= 400) { skipped++; continue; }
            const color = /\bcolou?r\s*=\s*(#[0-9a-f]{6}|#[0-9a-f]{3})\b/i.exec(line);
            shapes.push({
                kind, size,
                name: (head[2] || head[3] || kind).replace(/[_-]+/g, ' ').slice(0, 60),
                pos: numbers(line, 'pos', 3) || [0, 0, 0],
                rot: numbers(line, 'rot', 3) || [0, 0, 0],
                color: color ? expandColor(color[1]) : DEFAULT_COLORS[shapes.length % DEFAULT_COLORS.length]
            });
        }
        return { shapes, skipped };
    }

    function expandColor(value) {
        const hex = value.slice(1);
        return '#' + (hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex).toLowerCase();
    }

    // Triangles of one shape, Z up, wound so that normals point outwards. Nine numbers a triangle.
    function mesh(shape) {
        const out = [];
        const tri = (a, b, c) => out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
        const quad = (a, b, c, d) => { tri(a, b, c); tri(a, c, d); };
        const SEGMENTS = 32;
        const ring = (radius, i, z) => {
            const angle = (i % SEGMENTS) / SEGMENTS * Math.PI * 2;
            return [radius * Math.cos(angle), radius * Math.sin(angle), z];
        };
        if (shape.kind === 'box') {
            const [w, d, h] = shape.size.map(value => value / 2);
            const v = (x, y, z) => [x * w, y * d, z * h];
            quad(v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1));
            quad(v(-1, -1, -1), v(-1, 1, -1), v(1, 1, -1), v(1, -1, -1));
            quad(v(1, -1, -1), v(1, 1, -1), v(1, 1, 1), v(1, -1, 1));
            quad(v(-1, -1, -1), v(-1, -1, 1), v(-1, 1, 1), v(-1, 1, -1));
            quad(v(-1, 1, -1), v(-1, 1, 1), v(1, 1, 1), v(1, 1, -1));
            quad(v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1), v(-1, -1, 1));
        } else if (shape.kind === 'cylinder' || shape.kind === 'cone') {
            const [radius, height] = shape.size, low = -height / 2, high = height / 2;
            for (let i = 0; i < SEGMENTS; i++) {
                const a = ring(radius, i, low), b = ring(radius, i + 1, low);
                tri([0, 0, low], b, a);
                if (shape.kind === 'cone') tri(a, b, [0, 0, high]);
                else {
                    const c = ring(radius, i + 1, high), d = ring(radius, i, high);
                    quad(a, b, c, d);
                    tri([0, 0, high], d, c);
                }
            }
        } else {
            const radius = shape.size[0], rows = 16, columns = 24;
            const point = (row, column) => {
                const up = (row / rows - .5) * Math.PI, around = (column % columns) / columns * Math.PI * 2;
                const flat = row === 0 || row === rows ? 0 : Math.cos(up) * radius;
                return [flat * Math.cos(around), flat * Math.sin(around), Math.sin(up) * radius];
            };
            for (let row = 0; row < rows; row++) {
                for (let column = 0; column < columns; column++) {
                    const a = point(row, column), b = point(row, column + 1), c = point(row + 1, column + 1), d = point(row + 1, column);
                    if (row > 0) tri(a, b, c);
                    if (row < rows - 1) tri(a, c, d);
                }
            }
        }
        const [rx, ry, rz] = shape.rot.map(value => value * Math.PI / 180);
        for (let i = 0; i < out.length; i += 3) {
            let x = out[i], y = out[i + 1], z = out[i + 2], t;
            t = y * Math.cos(rx) - z * Math.sin(rx); z = y * Math.sin(rx) + z * Math.cos(rx); y = t;
            t = x * Math.cos(ry) + z * Math.sin(ry); z = -x * Math.sin(ry) + z * Math.cos(ry); x = t;
            t = x * Math.cos(rz) - y * Math.sin(rz); y = x * Math.sin(rz) + y * Math.cos(rz); x = t;
            out[i] = x + shape.pos[0]; out[i + 1] = y + shape.pos[1]; out[i + 2] = z + shape.pos[2];
        }
        return out;
    }

    function normal(t, i) {
        const ux = t[i + 3] - t[i], uy = t[i + 4] - t[i + 1], uz = t[i + 5] - t[i + 2];
        const vx = t[i + 6] - t[i], vy = t[i + 7] - t[i + 1], vz = t[i + 8] - t[i + 2];
        const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
        const length = Math.hypot(x, y, z) || 1;
        return [x / length, y / length, z / length];
    }

    // Binary STL in millimetres, ready for a 3D printer.
    function toSTL(shapes) {
        const meshes = shapes.map(mesh);
        const count = meshes.reduce((sum, item) => sum + item.length / 9, 0);
        const bytes = new Uint8Array(84 + count * 50), view = new DataView(bytes.buffer);
        view.setUint32(80, count, true);
        let at = 84;
        for (const t of meshes) {
            for (let i = 0; i < t.length; i += 9) {
                for (const value of normal(t, i)) { view.setFloat32(at, value, true); at += 4; }
                for (let k = 0; k < 9; k++) { view.setFloat32(at, t[i + k], true); at += 4; }
                at += 2;
            }
        }
        return bytes;
    }

    function utf8(text) {
        const binary = unescape(encodeURIComponent(text)), bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    // glTF binary: metres, Y up, one coloured mesh per shape.
    function toGLB(shapes) {
        const gltf = { asset: { version: '2.0', generator: 'GoldenoAI' }, scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [], buffers: [] };
        const chunks = [];
        let offset = 0;
        const linear = value => Math.pow(value / 255, 2.2);
        shapes.forEach((shape, index) => {
            const t = mesh(shape), count = t.length / 3;
            const positions = new Float32Array(t.length), normals = new Float32Array(t.length);
            const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
            for (let i = 0; i < t.length; i += 9) {
                const n = normal(t, i);
                for (let k = 0; k < 9; k += 3) {
                    positions.set([t[i + k] / 1000, t[i + k + 2] / 1000, -t[i + k + 1] / 1000], i + k);
                    normals.set([n[0], n[2], -n[1]], i + k);
                }
            }
            for (let i = 0; i < positions.length; i++) {
                const axis = i % 3;
                if (positions[i] < min[axis]) min[axis] = positions[i];
                if (positions[i] > max[axis]) max[axis] = positions[i];
            }
            for (const data of [positions, normals]) {
                gltf.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.byteLength, target: 34962 });
                const accessor = { bufferView: gltf.bufferViews.length - 1, componentType: 5126, count, type: 'VEC3' };
                if (data === positions) { accessor.min = min; accessor.max = max; }
                gltf.accessors.push(accessor);
                chunks.push(new Uint8Array(data.buffer));
                offset += data.byteLength;
            }
            const color = [1, 3, 5].map(at => linear(parseInt(shape.color.slice(at, at + 2), 16)));
            gltf.materials.push({ pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0, roughnessFactor: .8 } });
            gltf.meshes.push({ name: shape.name, primitives: [{ attributes: { POSITION: gltf.accessors.length - 2, NORMAL: gltf.accessors.length - 1 }, material: index }] });
            gltf.nodes.push({ name: shape.name, mesh: index });
            gltf.scenes[0].nodes.push(index);
        });
        gltf.buffers.push({ byteLength: offset });
        let json = utf8(JSON.stringify(gltf));
        const jsonLength = Math.ceil(json.length / 4) * 4;
        const bytes = new Uint8Array(12 + 8 + jsonLength + 8 + offset), view = new DataView(bytes.buffer);
        view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.length, true);
        view.setUint32(12, jsonLength, true); view.setUint32(16, 0x4e4f534a, true);
        bytes.fill(32, 20, 20 + jsonLength); bytes.set(json, 20);
        let at = 20 + jsonLength;
        view.setUint32(at, offset, true); view.setUint32(at + 4, 0x004e4942, true);
        at += 8;
        for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
        return bytes;
    }

    // While the AI rewrites something, untouched lines stay put and only new lines are typed.
    function mergeEdit(oldBody, newText, complete) {
        if (complete) return newText;
        const old = String(oldBody || '').split('\n'), next = String(newText || '').split('\n');
        let at = 0;
        for (let i = 0; i < next.length - 1; i++) {
            if (!next[i].trim()) continue;
            const found = old.indexOf(next[i], at);
            if (found >= 0) at = found + 1;
        }
        return next.concat(old.slice(at + (next[next.length - 1] ? 1 : 0))).join('\n');
    }

    // Which kind of thing does this request ask for? null leaves the message to the normal chat and tools.
    function intent(prompt) {
        const text = String(prompt || '').trim();
        if (!text) return null;
        if (/^(?:please\s+)?(?:what|why|how|when|who|where|explain|define|debug|review|summari[sz]e|translate|is|are|does|can i|should)\b/i.test(text)) return null;
        if (!/\b(?:make|create|generate|build|design|write|draft|prepare|draw|paint|model|animate|bring|produce|compose|give me|i (?:need|want)|can you|could you|do me)\b/i.test(text)) return null;
        // "make this photo move", "animate my picture": the request is about a picture itself, not a scene with movement in it.
        if (/\b(?:make|bring)\s+(?:this|that|the|my|a)\s+(?:last\s+)?(?:photo|picture|image|pic)\s+(?:move|moving|come alive|alive|animated|to life)\b|\banimate\s+(?:this|that|the|my|a)\s+(?:last\s+)?(?:photo|picture|image|pic)\b/i.test(text)) return 'animate';
        if (/\b(?:games?|flash ?cards?|quiz|exam|sticky notes?|study (?:sheet|guide)|video|clip)\b/i.test(text)) return null;
        if (/\b(?:generate|create|make|draw|paint)\s+(?:me\s+)?(?:(?:an?|some)\s+)?(?:(?!(?:card|with|for|about|of|to|from|in|on)\b)[\w-]+\s+){0,3}?(?:photo|picture|pic|image|illustration|painting|drawing|wallpaper|portrait)s?\b(?!\s+(?:editor|gallery|album|frame|app|website|book|collage|slideshow|upload))/i.test(text)) return 'image';
        if (/\b(?:3[\s-]?d|three[\s-]dimensional|stl|glb)\b/i.test(text)) return 'model3d';
        if (/\b(?:presentation|powerpoint|pptx|slides?|slide ?deck|pitch ?deck)\b/i.test(text)) return 'presentation';
        if (/\b(?:animation|animated|animate|card|invitation|poster|flyer|logo|banner|infographic|certificate|brochure|menu|website|web ?page|landing page|web ?app|app|calculator|dashboard|widget|countdown|timer|artifact|design|svg|html)\b/i.test(text)) return 'html';
        if (/\bword\s+(?:problem|count|search)\b/i.test(text)) return null;
        if (/\b(?:(?:in|as) (?:a )?word|word (?:doc(?:ument)?|file)|docx|pdf|document|report|essay|letter|resume|cv|proposal|contract|handout|article|worksheet|speech)\b/i.test(text)) return 'document';
        return null;
    }

    // The graph a 3D model stands on: a round step, and marks measured from the model's own edges (millimetres in).
    function ruler(min, max) {
        const size = [0, 1, 2].map(k => Math.max(0, max[k] - min[k])), biggest = Math.max(...size) || 1;
        const rough = biggest / 5, power = Math.pow(10, Math.floor(Math.log10(rough))), digit = rough / power;
        const step = (digit < 1.5 ? 1 : digit < 3.5 ? 2 : digit < 7.5 ? 5 : 10) * power;
        const [unit, scale] = biggest < 100 ? ['mm', 1] : biggest < 2000 ? ['cm', 10] : ['m', 1000];
        const text = value => String(Number((value / scale).toFixed(2)));
        const marks = size.map(length => Array.from({ length: Math.max(1, Math.ceil(length / step - 1e-6)) }, (_, n) => ({ at: (n + 1) * step, text: text((n + 1) * step) })));
        return { step, unit, marks, caption: 'Width ' + text(size[0]) + ' · Depth ' + text(size[1]) + ' · Height ' + text(size[2]) + ' ' + unit };
    }

    // A short follow-up about work that was just made: "make it blue", "more detailed", "longer", "in Arabic".
    function isEdit(prompt) {
        const text = String(prompt || '').trim().replace(/^(?:(?:ok(?:ay)?|yes|no|now|and|also|but|please|can you|could you|i want(?: it)?(?: to be)?|it should be|should be)[\s,]+)+/i, '');
        if (/^(?:change|edit|update|fix|make (?:it|the|this|that|them)|add|remove|delete|rewrite|reword|redo|replace|swap|move|put|use|turn (?:it|the|this)|shorten|lengthen|expand|extend|continue|finish|simplify|improve|polish|increase|decrease|reduce|enlarge|rotate|rename|insert|include|recolou?r|translate (?:it|this|that))\b/i.test(text)) return true;
        if (text.length > 120 || /\?\s*$/.test(text)) return false;
        return /^(?:(?:a (?:bit|little|lot)|much|even|way|slightly|too)\s+)*(?:more|less|fewer|long(?:er)?|short(?:er)?|simpler?|bigger|smaller|larger|brighter|dark(?:er)?|lighter|better|nicer|prettier|cleaner|bolder|higher|lower|taller|wider|narrower|thicker|thinner|funnier|faster|slower|softer|rounder|deeper|warmer|colou?rful|detailed|professional|modern|same but|again but|without)\b/i.test(text) ||
            /^in (?:arabic|english|french|spanish|german|italian|portuguese|turkish|urdu|hindi|farsi|persian|russian|chinese|japanese|korean|dutch|swedish|[\w-]+ colou?rs?|(?:red|blue|green|gold|black|white|pink|purple|orange|yellow))\b/i.test(text);
    }

    const api = { TYPES, parseStream, parseWork, patchScene, recover, titleFrom, docBlocks, slides, exportable, scene, mesh, normal, toSTL, toGLB, mergeEdit, intent, ruler, isEdit };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.GoldenoCore = api;
})(this);
