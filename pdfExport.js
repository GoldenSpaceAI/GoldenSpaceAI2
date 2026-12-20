'use strict';

const WIN_ANSI = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ';
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 52;

function pdfString(text) {
    const bytes = [];
    for (const character of String(text).normalize('NFC')) {
        const code = character.codePointAt(0);
        if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
            bytes.push(code);
        } else {
            const index = WIN_ANSI.indexOf(character);
            if (index >= 0 && character !== '\0') bytes.push(128 + index);
            else if (character !== '\r') {
                if (/\p{Letter}/u.test(character) && !/\p{Script=Latin}/u.test(character)) {
                    throw Object.assign(new Error('This PDF uses a script unsupported by direct export. Studio can save it using Print.'), { code: 'pdf_print_required' });
                }
                const base = character.normalize('NFKD').replace(/\p{Mark}/gu, '');
                bytes.push(base.length === 1 && /[ -~]/.test(base) ? base.charCodeAt(0) : 63);
            }
        }
    }
    return '<' + bytes.map(byte => byte.toString(16).padStart(2, '0')).join('') + '>';
}

function wrappedLines(value, maxCharacters) {
    return String(value).split(/\r?\n/).flatMap(paragraph => {
        const lines = [];
        let current = '';
        for (const word of paragraph.trim().split(/\s+/)) {
            if (current && current.length + word.length + 1 > maxCharacters) {
                lines.push(current);
                current = '';
            }
            const chunks = Array.from(word.matchAll(new RegExp('.{1,' + maxCharacters + '}', 'gu')), match => match[0]);
            if (!chunks.length) continue;
            if (chunks.length > 1) lines.push(...chunks.slice(0, -1));
            current = current ? current + ' ' + chunks.at(-1) : chunks.at(-1);
        }
        lines.push(current);
        return lines;
    });
}

function createPdf(data) {
    const pages = [];
    let page;
    let y;
    function nextPage() {
        page = [];
        pages.push(page);
        y = PAGE_HEIGHT - MARGIN;
    }
    function text(value, size = 11, bold = false, color = '0.14 0.18 0.23') {
        if (!value) return;
        const columns = Math.floor((PAGE_WIDTH - 2 * MARGIN) / (size * 0.99));
        for (const line of wrappedLines(value, columns)) {
            if (y < MARGIN + size) nextPage();
            if (line) page.push('BT /' + (bold ? 'Bold' : 'Body') + ' ' + size + ' Tf ' + color + ' rg 1 0 0 1 ' +
                MARGIN + ' ' + y + ' Tm ' + pdfString(line) + ' Tj ET');
            y -= size + 5;
        }
    }
    nextPage();
    text('GoldenoAI', 10, true, '0.43 0.31 0.07');
    y -= 10;
    text(data.title, 26, true);
    text(data.subtitle, 13);
    for (const section of data.slides) {
        if (y < MARGIN + 90) nextPage();
        y -= 12;
        text(section.eyebrow, 9, true, '0.43 0.31 0.07');
        text(section.title, 16, true);
        text(section.subtitle);
        text(section.body);
        text(section.stat, 13, true);
        text(section.quote);
        text(section.attribution, 9);
        for (const item of section.bullets) text('• ' + item);
        for (const [title, items] of [[section.leftTitle, section.leftBullets], [section.rightTitle, section.rightBullets]]) {
            text(title, 11, true);
            for (const item of items) text('• ' + item);
        }
    }

    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, index) => 5 + index * 2 + ' 0 R').join(' ') + '] >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
    ];
    for (const [index, lines] of pages.entries()) {
        const stream = lines.join('\n') + '\n';
        objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PAGE_WIDTH + ' ' + PAGE_HEIGHT +
            '] /Resources << /Font << /Body 3 0 R /Bold 4 0 R >> >> /Contents ' + (6 + index * 2) + ' 0 R >>');
        objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream');
    }
    objects.push('<< /Title ' + pdfString(data.title) + ' /Author (GoldenoAI) >>');
    let file = '%PDF-1.4\n';
    const offsets = ['0000000000 65535 f \n'];
    for (const [index, object] of objects.entries()) {
        offsets.push(String(file.length).padStart(10, '0') + ' 00000 n \n');
        file += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    }
    const xref = file.length;
    file += 'xref\n0 ' + offsets.length + '\n' + offsets.join('') +
        'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R /Info ' + objects.length +
        ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    return Buffer.from(file, 'ascii');
}

module.exports = { createPdf };
