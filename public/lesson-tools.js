(() => {
    const studySheet = typeof module === 'object' && module.exports ? require('./study-sheet') : window.StudySheet;
    const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
    const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const types = new Set(['flowchart', 'diagram', 'inline_quiz', 'flashcards', 'sticky_notes', 'chart', 'timeline', 'comparison_table', 'simulation', 'animated_process', 'study_sheet']);

    const instruction = [
        'Teach with a short explanation, a concrete example, and a check for understanding when helpful. Place a component next to the idea it illustrates using a marker on its own line such as [[VISUAL 1]] for the first component. Then provide the interactive-json block at the end. Do not put markers inside other code blocks or mention the markers to the user. Use up to four components for distinct purposes.',
        'For sequences or relationships, use flowchart or diagram with rows (2–5 arrays of 1–4 objects {label,detail}) and optional connectors (one short label between each row). Every row is a stage, and its nodes share a connection to the next row. Use diagram when a learner can tap parts to reveal details.',
        'For animation or step-by-step teaching, use animated_process with stages [{label,detail,tone}]. Tone describes the outgoing arrow and is neutral, oxygen_rich, or oxygen_poor. Use loop:true only for true cycles. For human blood circulation use the four stages right heart, lungs, left heart, body in that order, then loop back to the right heart. Use oxygen_poor, oxygen_rich, oxygen_rich, oxygen_poor in that order.',
        'Choose the format by concept. Biology uses labeled systems and process animations. Chemistry uses connected particles or steps showing electron transfer. Physics uses variable controls, force diagrams, or measured plots. Mathematics uses plots and worked steps. History uses timelines or causes. English uses labeled sentence parts, relationships, or a quick check.',
        'For practice use inline_quiz with questions [{question,options,correctIndex,explanation}], 2–5 choices and exactly one correct answer (zero-based). For memorization use flashcards with cards [{front,back}]. For takeaways use sticky_notes with notes [{title,text}].',
        'For data comparisons use chart with unit and items [{label,value}] (a signed horizontal bar chart, or set chartType:"pie" for a nonnegative parts-of-a-whole chart) or comparison_table with columns [string] and rows [[string]]. Use actual numerical data if it was supplied or verified; label hypothetical examples explicitly. For chronology use timeline with events [{when,title,detail}] in chronological order.',
        'For an experiment outside the wave tool, use simulation with variable, output, optional unit, and ordered samples [{input,value,detail}] with increasing numeric input. The slider steps through these samples and shows the corresponding result. Keep calculations accurate. Use only the structured types and standard Markdown, never executable instructions.'
    ].join(' ');

    function cleanQuestion(q) {
        const question = text(q?.question, 360);
        const options = list(q?.options, 5).map(value => text(value, 180));
        const correctIndex = q?.correctIndex;
        if (!question || options.length < 2 || options.some(x => !x) || new Set(options).size !== options.length ||
            !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) return null;
        return { question, options, correctIndex, explanation: text(q.explanation, 400) };
    }

    function clean(tool) {
        if (!tool || !types.has(tool.type)) return null;
        const base = { type: tool.type, title: text(tool.title, 140), description: text(tool.description, 400) };
        switch (tool.type) {
            case 'study_sheet': return studySheet?.clean(tool, validateComponent) || null;
            case 'diagram':
            case 'flowchart': {
                const rows = list(tool.rows, 5).map(row => list(row, 4).map(node => ({
                    label: text(node?.label, 92), detail: text(node?.detail, 350)
                })).filter(node => node.label));
                return rows.length >= 2 && rows.every(row => row.length)
                    ? { ...base, rows, connectors: list(tool.connectors, 4).map(label => text(label, 55)) } : null;
            }
            case 'animated_process': {
                const stages = list(tool.stages, 8).map(stage => ({
                    label: text(stage?.label, 90),
                    detail: text(stage?.detail, 450),
                    tone: ['oxygen_rich', 'oxygen_poor'].includes(stage?.tone) ? stage.tone : 'neutral'
                }));
                return stages.length >= 2 && stages.every(stage => stage.label && stage.detail)
                    ? { ...base, stages, loop: tool.loop === true } : null;
            }
            case 'inline_quiz': {
                const questions = list(tool.questions, 6).map(cleanQuestion).filter(Boolean);
                return questions.length ? { ...base, questions } : null;
            }
            case 'flashcards': {
                const cards = list(tool.cards, 10).map(card => ({
                    front: text(card?.front, 180), back: text(card?.back, 480)
                })).filter(card => card.front && card.back);
                return cards.length ? { ...base, cards } : null;
            }
            case 'sticky_notes': {
                const notes = list(tool.notes, 6).map(note => ({
                    title: text(note?.title, 90), text: text(note?.text, 400)
                })).filter(note => note.text);
                return notes.length ? { ...base, notes } : null;
            }
            case 'chart': {
                const items = list(tool.items, 10).map(item => ({
                    label: text(item?.label, 90), value: item?.value
                })).filter(item => item.label && Number.isFinite(item.value));
                const pie = tool.chartType === 'pie';
                if (!items.length || pie && (items.some(item => item.value < 0) ||
                    !items.some(item => item.value > 0))) return null;
                return { ...base, items, chartType: pie ? 'pie' : 'bar', unit: text(tool.unit, 32) };
            }
            case 'timeline': {
                const events = list(tool.events, 10).map(event => ({
                    when: text(event?.when, 60), title: text(event?.title, 110), detail: text(event?.detail, 500)
                })).filter(event => event.when && event.title);
                return events.length ? { ...base, events } : null;
            }
            case 'comparison_table': {
                const columns = list(tool.columns, 6).map(column => text(column, 65));
                const rows = list(tool.rows, 20).filter(row => Array.isArray(row) && row.length === columns.length)
                    .map(row => row.map(cell => Number.isFinite(cell) ? String(cell) : text(cell, 300)));
                return columns.length >= 2 && columns.every(Boolean) && rows.length ? { ...base, columns, rows } : null;
            }
            case 'simulation': {
                const samples = list(tool.samples, 30).map(sample => ({
                    input: sample?.input, value: sample?.value, detail: text(sample?.detail, 300)
                })).filter(sample => Number.isFinite(sample.input) && Number.isFinite(sample.value))
                    .sort((left, right) => left.input - right.input)
                    .filter((sample, index, all) => index === 0 || all[index - 1].input !== sample.input);
                const variable = text(tool.variable, 70), output = text(tool.output, 70);
                return samples.length >= 2 && variable && output ? { ...base, samples, variable, output, unit: text(tool.unit, 32) } : null;
            }
            default: return null;
        }
    }

    function cleanInteractiveTool(tool) {
        const text=(value,limit)=>typeof value==='string'?value.trim().slice(0,limit):'';
        const title=text(tool.title,160), description=text(tool.description,500);
        if(tool.type==='calculator'){
            if(!['add','subtract','multiply','divide','percent_of','percent_change','power','sqrt','hypotenuse'].includes(tool.operation)||!Array.isArray(tool.inputs))return null;
            const count=tool.operation==='sqrt'?1:2;
            const inputs=tool.inputs.slice(0,count).map((input,index)=>({label:text(input?.label,48)||('Value '+(index+1)),value:Number.isFinite(input?.value)?Math.min(1e12,Math.max(-1e12,input.value)):0}));
            return inputs.length===count?{type:tool.type,title:title||'Calculator',description,operation:tool.operation,inputs,resultLabel:text(tool.resultLabel,48)||'Result'}:null;
        }
        if(tool.type==='knowledge_check'){
            const question=text(tool.question,400);
            const options=Array.isArray(tool.options)?tool.options.slice(0,5).map(option=>text(option,240)):[];
            if(!question||options.length<2||options.some(option=>!option)||!Number.isInteger(tool.correctIndex)||tool.correctIndex<0||tool.correctIndex>=options.length)return null;
            return {type:tool.type,title:title||'Quick check',description,question,options,correctIndex:tool.correctIndex,explanation:text(tool.explanation,500)};
        }
        if(tool.type==='walkthrough'){
            const steps=Array.isArray(tool.steps)?tool.steps.slice(0,8).map(step=>({title:text(step?.title,100),detail:text(step?.detail,600)})).filter(step=>step.title&&step.detail):[];
            return steps.length?{type:tool.type,title:title||'Walkthrough',description,steps}:null;
        }
        return null;
    }


    function validate(visualizations) {
        return visualizations.slice(0, 4).map(visual => {
            try { return validateComponent(visual); }
            catch (_) { return null; }
        });
    }

    function validateComponent(v) {
        if (!v || typeof v !== 'object') return null;
        if (!['wave','graph','number_line'].includes(v.type)) return clean(v) || cleanInteractiveTool(v);
        const graph = {
            type: v.type === 'number_line' ? 'graph' : v.type,
            title: String(v.title || (v.type === 'wave' ? 'Wave simulation' : v.type === 'number_line' ? 'Number line' : 'Interactive graph')).slice(0, 160),
            description: String(v.description || '').slice(0, 500)
        };
        if (v.type === 'wave') {
            graph.amplitude = Math.max(0.1, Math.min(5, Number(v.amplitude) || 2));
            graph.frequency = Math.max(0.1, Math.min(5, Number(v.frequency) || 1));
            graph.wavelength = Math.max(0.2, Math.min(10, Number(v.wavelength) || 4));
            graph.amplitudeUnit = String(v.amplitudeUnit || 'cm').slice(0, 16);
            graph.frequencyUnit = String(v.frequencyUnit || 'Hz').slice(0, 16);
            graph.wavelengthUnit = String(v.wavelengthUnit || 'm').slice(0, 16);
            graph.time = 0;
        } else {
            graph.graphType = v.type === 'number_line' ? 'number_line' : String(v.graphType || (Array.isArray(v.inequalities) ? 'number_line' : 'coordinate')).toLowerCase();
            if (!['coordinate', 'scatter', 'function', 'inequality', 'number_line'].includes(graph.graphType)) graph.graphType = 'coordinate';
            graph.xLabel = String(v.xLabel || (graph.graphType === 'number_line' ? 'Number' : 'x')).slice(0, 40);
            graph.yLabel = String(v.yLabel || 'y').slice(0, 40);
            graph.xMin = v.xMin != null && v.xMin !== '' && Number.isFinite(Number(v.xMin)) ? Math.max(-1000000, Math.min(1000000, Number(v.xMin))) : null;
            graph.xMax = v.xMax != null && v.xMax !== '' && Number.isFinite(Number(v.xMax)) ? Math.max(-1000000, Math.min(1000000, Number(v.xMax))) : null;
            graph.yMin = v.yMin != null && v.yMin !== '' && Number.isFinite(Number(v.yMin)) ? Math.max(-1000000, Math.min(1000000, Number(v.yMin))) : null;
            graph.yMax = v.yMax != null && v.yMax !== '' && Number.isFinite(Number(v.yMax)) ? Math.max(-1000000, Math.min(1000000, Number(v.yMax))) : null;
            function cleanPoints(list, limit) {
                return (Array.isArray(list) ? list : []).slice(0, limit || 100).map(function(p) {
                    return { x: Number(p?.x ?? NaN), y: Number(p?.y ?? NaN), label: String(p && p.label || '').slice(0, 48) };
                }).filter(function(p) { return Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) <= 1000000 && Math.abs(p.y) <= 1000000; });
            }
            graph.points = cleanPoints(v.points, 200);
            graph.series = (Array.isArray(v.series) ? v.series : []).slice(0, 8).map(function(s) {
                return { label: String(s && (s.label || s.equation) || 'Function').slice(0, 80), equation: String(s && s.equation || '').slice(0, 100), points: cleanPoints(s && s.points, 120) };
            }).filter(function(s) { return s.points.length >= 2; });
            graph.connect = v.connect === true;
            graph.relation = String(v.relation || '').slice(0, 100);
            graph.strict = typeof v.strict === 'boolean' ? v.strict : /\s(?:<|>)\s/.test(graph.relation);
            graph.shade = ['above', 'below', 'left', 'right'].includes(String(v.shade)) ? String(v.shade) : 'above';
            graph.boundaryPoints = cleanPoints(v.boundaryPoints, 200);
            graph.inequalities = (Array.isArray(v.inequalities) ? v.inequalities : []).slice(0, 8).map(function(item) {
                const operator = String(item && item.operator || '');
                const value = Number(item?.value ?? NaN);
                if (!['<', '<=', '>', '>='].includes(operator) || !Number.isFinite(value)) return null;
                return { operator: operator, value: Math.max(-1000000, Math.min(1000000, value)), label: String(item.label || '').slice(0, 48) };
            }).filter(Boolean);
            graph.min = v.min != null && v.min !== '' && Number.isFinite(Number(v.min)) ? Math.max(-1000000, Math.min(1000000, Number(v.min))) : null;
            graph.max = v.max != null && v.max !== '' && Number.isFinite(Number(v.max)) ? Math.max(-1000000, Math.min(1000000, Number(v.max))) : null;
            const color = String(v.color || v.graphColor || '');
            graph.graphColor = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ? color : '#44bcae';
            if (graph.graphType === 'number_line') {
                if (!graph.inequalities.length) return null;
            } else if (graph.graphType === 'function') {
                if (!graph.series.length && graph.points.length < 2) return null;
            } else if (graph.graphType === 'inequality') {
                if (graph.boundaryPoints.length < 2) return null;
            } else if (graph.graphType !== 'coordinate' && graph.points.length < 1) return null;
        }
        return graph;
    }

    const markers = /^[ \t]*\[\[VISUAL\s+(\d+)\]\][ \t]*\r?$/gmi;
    const fence = /^ {0,3}`{3,}interactive-json[ \t]*(?:\r?\n|$)([\s\S]*?)(?:^ {0,3}`{3,}[ \t]*(?=\r?$)|$(?![\s\S]))/im;

    const jsonFence = /^ {0,3}`{3,}json[ \t]*\r?\n([\s\S]*?)^ {0,3}`{3,}[ \t]*(?=\r?$)/gim;
    const lessonType = /"type"\s*:\s*"interactive_visualization"/;

    // Models sometimes omit "type" and return only {"text": ..., "visualizations": [...]}.
    const isBareEnvelope = raw => /^\{\s*"(?:text|visualizations)"\s*:/.test(raw) &&
        /"text"\s*:\s*"/.test(raw) && /"visualizations"\s*:\s*\[/.test(raw);

    const isLessonEnvelope = raw => lessonType.test(raw) || isBareEnvelope(raw) ||
        /^\{\s*"type"\s*:\s*"json_object"\s*,\s*"text"\s*:/.test(raw);

    function findBlock(source) {
        return fence.exec(source) || Array.from(source.matchAll(jsonFence)).find(match => isLessonEnvelope(match[1].trim()));
    }

    function hasPayload(source) {
        const input = String(source || '').trim();
        return Boolean(findBlock(input)) || (input.startsWith('{') && isLessonEnvelope(input));
    }

    function read(source) {
        const block = findBlock(source);
        const prose = block ? source.replace(block[0], '').trim() : source.trim();
        const raw = (block ? block[1] : source).trim().replace(/^`{3}(?:json)?\s*/i, '').replace(/\s*`{3}$/i, '');
        if (!block && (!raw.startsWith('{') || !isLessonEnvelope(raw))) return null;
        try {
            if (raw.length > 128000) return { prose, data: null, reason: 'oversized_payload' };
            const data = JSON.parse(raw);
            const bare = data && data.type === undefined && typeof data.text === 'string' && Array.isArray(data.visualizations);
            if (!data || (!bare && !['interactive_visualization', 'json_object'].includes(data.type))) {
                return { prose, data: null, reason: 'invalid_envelope' };
            }
            return { prose: block ? prose : '', data };
        } catch (_) {
            const field = /"text"\s*:\s*("(?:[^"\\]|\\[\s\S])*")/.exec(raw);
            let recovered = '';
            if (field) {
                try { recovered = text(JSON.parse(field[1]), 10000); } catch (_) {}
            }
            return { prose: (block ? prose : '') || recovered, data: null, reason: 'invalid_json' };
        }
    }

    function parse(input) {
        const result = read(String(input || ''));
        if (!result) return null;
        const candidates = validate(Array.isArray(result.data?.visualizations) ? result.data.visualizations : []);
        const visualizations = candidates.filter(Boolean);
        if (!visualizations.length) return { text: (result.prose || text(result.data?.text, 10000)).replace(markers, '').trim() || 'This response could not be displayed. Use Retry to generate it again.', visualizations: [] };
        const sheetSummary = visualizations.find(visual => visual.type === 'study_sheet')?.blocks
            .find(block => block.kind === 'text')?.text;
        const prose = result.prose || text(result.data.text, 10000) || sheetSummary || 'Explore the visual below.';
        return { text: prose.replace(markers, '').trim() || 'Explore the visual below.',
            layout: placement(prose, candidates), visualizations };
    }

    const routes = [
        {
            topic: /\b(?:blood circulation|circulation of blood|circulatory system|how (?:does )?blood (?:circulat\w*|flow\w*|travel\w*))\b/i,
            accepts: [],
            visual: { type: 'animated_process', title: 'Human blood circulation', loop: true, stages: [
                { label: 'Right side of the heart', tone: 'oxygen_poor', detail: 'The right atrium receives oxygen-poor blood from the body. The right ventricle pumps it through the pulmonary arteries to the lungs.' },
                { label: 'Lungs', tone: 'oxygen_rich', detail: 'Blood releases carbon dioxide and picks up oxygen in the lung capillaries. It returns to the left atrium through the pulmonary veins.' },
                { label: 'Left side of the heart', tone: 'oxygen_rich', detail: 'The left ventricle pumps oxygen-rich blood through the aorta to the body.' },
                { label: 'Body', tone: 'oxygen_poor', detail: 'At the body’s capillaries, blood delivers oxygen to tissues and picks up carbon dioxide. It returns through veins to the right atrium.' }
            ] }
        },
        {
            topic: /\bionic bond(?:s|ing| formation)?\b/i,
            accepts: ['animated_process', 'diagram', 'flowchart', 'walkthrough'],
            visual: { type: 'animated_process', title: 'How sodium and chlorine form an ionic bond', stages: [
                { label: 'Na and Cl atoms', detail: 'Sodium has one outer-shell electron. Chlorine has seven outer-shell electrons.' },
                { label: 'Electron transfer', detail: 'Sodium loses one electron to form Na⁺. Chlorine gains that electron to form Cl⁻.' },
                { label: 'Na⁺ and Cl⁻ attract', detail: 'The oppositely charged ions attract. In solid sodium chloride, many ions form a repeating crystal lattice.' }
            ] }
        },
        {
            topic: /\bnewton[’']?s?\s+(?:(?:second|three)\s+)?laws?(?: of motion)?\b/i,
            accepts: ['simulation'],
            visual: { type: 'simulation', title: 'Newton’s second law', description: 'Keep the cart’s mass fixed at 2 kg. Change the net force to see how its acceleration changes.',
                variable: 'Net force (N)', output: 'Acceleration', unit: 'm/s²',
                samples: [0, 2, 4, 6, 8, 10].map(input => ({ input, value: input / 2, detail: 'Acceleration = net force ÷ mass = ' + input + ' N ÷ 2 kg.' })) }
        },
        {
            topic: /\blinear equations?\b/i,
            accepts: ['graph'],
            visual: { type: 'graph', graphType: 'function', title: 'Graphing a linear equation', description: 'Example: y = 2x + 1. For each step of 1 to the right, y increases by 2.',
                series: [{ label: 'y = 2x + 1', equation: 'y = 2x + 1', points: [-2, -1, 0, 1, 2].map(x => ({ x, y: 2 * x + 1 })) }] }
        },
        {
            topic: /\b(?:water|hydrologic(?:al)?) cycle\b/i,
            accepts: ['animated_process', 'flowchart', 'diagram'],
            visual: { type: 'animated_process', title: 'The water cycle', loop: true, stages: [
                { label: 'Evaporation', detail: 'The Sun warms liquid water, and some becomes water vapor in the atmosphere.' },
                { label: 'Condensation', detail: 'As moist air cools, water vapor condenses into tiny droplets that form clouds.' },
                { label: 'Precipitation', detail: 'Water falls from clouds as rain, snow, or other precipitation.' },
                { label: 'Collection and runoff', detail: 'Water collects in rivers, lakes, oceans, and the ground. Some of it later evaporates.' }
            ] }
        }
    ];

    function teachingRoute(prompt) {
        if (/\b(?:plain text|text only|no (?:graphs?|visuals?|diagrams?|animations?|interactive (?:tools?|elements?))|without (?:any )?(?:graphs?|visuals?|diagrams?|animations?)|translate|spell|define)\b/i.test(prompt)) return null;
        const matches = routes.filter(route => route.topic.test(prompt));
        return matches.length === 1 ? matches[0] : null;
    }

    function finalize(input, prompt, warn = () => {}, guided = false) {
        const source = String(input || '');
        if (!source.trim()) return source;
        const reply = read(source);
        const route = teachingRoute(String(prompt || ''));
        const candidates = validate(Array.isArray(reply?.data?.visualizations) ? reply.data.visualizations : []);
        const showcase = guided && studySheet?.wantsShowcase(prompt);
        if (showcase) {
            for (const visual of candidates) {
                if (visual?.type === 'study_sheet' && visual.blocks.some(block => block.kind === 'drawing' || block.kind === 'visual')) {
                    visual.showcase = true;
                }
            }
        }
        const hasSheet = candidates.some(visual => visual?.type === 'study_sheet' &&
            (showcase ? visual.showcase : visual.checks.length));
        const fallbackSheet = guided && !hasSheet ? studySheet?.fallback(prompt) : null;
        if (guided && !hasSheet) warn('study_guide_missing');
        if (!reply && !route && !fallbackSheet) return source;
        if (reply?.reason) warn(reply.reason);
        else if (reply && (!candidates.length || candidates.includes(null))) warn('invalid_component');
        const indexes = new Map();
        const needsFallback = !fallbackSheet && route && !candidates.some(visual => visual &&
            (visual.type === 'study_sheet' || route.accepts.includes(visual.type)));
        const visualizations = candidates.filter((candidate, index) => {
            if (!candidate || fallbackSheet && (candidate.type === 'study_sheet' || indexes.size === 3)) return false;
            if (needsFallback && !route.accepts.length &&
                ['diagram', 'flowchart', 'animated_process'].includes(candidate.type)) return false;
            if (needsFallback && indexes.size === 3) return false;
            indexes.set(index + 1, indexes.size + 1);
            return true;
        });
        if (fallbackSheet) visualizations.push(fallbackSheet);
        if (needsFallback) {
            warn(reply ? 'lesson_fallback' : 'missing_visual');
            visualizations.push(route.visual);
        }
        const prose = (reply ? reply.prose || text(reply.data?.text, 10000) : source)
            .replace(markers, (_, index) => {
                const position = indexes.get(Number(index));
                return position && position <= visualizations.length ? '[[VISUAL ' + position + ']]' : '';
            }).trim();
        if (!visualizations.length) return prose || 'The visual could not be displayed. Try asking again.';
        return prose + '\n\n```interactive-json\n' + JSON.stringify({ type: 'interactive_visualization', visualizations }) + '\n```';
    }

    function placement(prose, candidates) {
        const indexes = new Map();
        candidates.forEach((component, index) => {
            if (component) indexes.set(index + 1, indexes.size);
        });
        const layout = [], used = new Set();
        const pieces = prose.split(/^[ \t]*\[\[VISUAL\s+(\d+)\]\][ \t]*\r?$/gmi);
        for (let index = 0; index < pieces.length; index += 2) {
            const paragraph = pieces[index].trim();
            if (paragraph) layout.push({ text: paragraph });
            const card = indexes.get(Number(pieces[index + 1]));
            if (card !== undefined && !used.has(card)) {
                used.add(card);
                layout.push({ card });
            }
        }
        if (!used.size) return null;
        for (const card of indexes.values()) if (!used.has(card)) layout.push({ card });
        return layout;
    }

    const names = {
        flowchart:'Flowchart', diagram:'Diagram', inline_quiz:'Quick practice', flashcards:'Flashcards',
        sticky_notes:'Sticky notes', chart:'Chart', timeline:'Timeline', comparison_table:'Comparison', simulation:'Simulation', animated_process:'Animated process'
    };

    function diagram(tool) {
        return '<div class="lesson-diagram">' + tool.rows.map((row, index) => {
            const size = row.length;
            const nodes = row.map((node, column) => {
                const pin = (column + .5) * 100 / size;
                const connector = index > 0 ? '<path d="M50 0V8H' + pin + 'V16 M' + (pin - 1) + ' 13L' + pin + ' 16L' + (pin + 1) + ' 13"/>' : '';
                const label = escape(node.label);
                return { connector, html: node.detail
                    ? '<details class="lesson-node"><summary>' + label + '</summary><p>' + escape(node.detail) + '</p></details>'
                    : '<div class="lesson-node lesson-node-label">' + label + '</div>' };
            });
            const label = index && tool.connectors[index - 1];
            return (index ? '<div class="lesson-join">' +
                (label ? '<span>' + escape(label) + '</span>' : '') +
                '<svg viewBox="0 0 100 17" preserveAspectRatio="none" aria-hidden="true">' +
                nodes.map(node => node.connector).join('') + '</svg></div>' : '') +
                '<div class="lesson-nodes" style="--lesson-columns:' + size + '">' + nodes.map(node => node.html).join('') + '</div>';
        }).join('') + '</div>';
    }

    function animatedProcess(tool) {
        const oxygen = tool.stages.some(stage => stage.tone !== 'neutral');
        const stages = tool.loop ? [...tool.stages, tool.stages[0]] : tool.stages;
        return '<div class="lesson-process"><div class="lesson-process-controls">' +
            '<button type="button" data-process-action="play">Play</button>' +
            '<button type="button" data-process-action="pause" disabled>Pause</button>' +
            '<button type="button" data-process-action="reset">Reset</button></div>' +
            (oxygen ? '<p class="lesson-process-key"><span class="oxygen_rich">Oxygen-rich</span><span class="oxygen_poor">Oxygen-poor</span></p>' : '') +
            '<ol data-loop="' + tool.loop + '">' + stages.map((stage, index) => {
                const link = index < stages.length - 1
                    ? '<span aria-hidden="true" class="lesson-process-link ' + stage.tone + '"><svg viewBox="0 0 20 36"><path d="M10 2V32 M5 27L10 32L15 27"/></svg><i hidden></i></span>' : '';
                const label = index === tool.stages.length ? 'Back to ' + stage.label : stage.label;
                return '<li><button type="button" data-process-stage aria-pressed="' + (index === 0) + '">' +
                    escape(label) + '</button><p hidden>' + escape(stage.detail) + '</p>' + link + '</li>';
            }).join('') + '</ol><p class="lesson-process-detail" role="status">' + escape(tool.stages[0].detail) +
            '</p></div>';
    }

    const processStates = new WeakMap();

    function processAction(button) {
        const panel = button.closest('.lesson-process');
        const nodes = [...panel.querySelectorAll('[data-process-stage]')];
        const dots = [...panel.querySelectorAll('.lesson-process-link i')];
        const detail = panel.querySelector('.lesson-process-detail');
        const play = panel.querySelector('[data-process-action="play"]');
        const pause = panel.querySelector('[data-process-action="pause"]');
        const loop = panel.querySelector('ol').dataset.loop === 'true';
        const state = processStates.get(panel) || { elapsed: 0, frame: 0, last: null };
        processStates.set(panel, state);

        function select(selected) {
            nodes.forEach((node, index) => node.setAttribute('aria-pressed', String(index === selected)));
            detail.textContent = nodes[selected].nextElementSibling.textContent;
        }

        function stop() {
            cancelAnimationFrame(state.frame);
            state.last = null;
            play.disabled = false;
            pause.disabled = true;
        }

        const duration = 1450;
        function tick(now) {
            if (!panel.isConnected) return;
            state.elapsed += state.last === null ? 0 : now - state.last;
            state.last = now;
            const total = dots.length * duration;
            if (!loop && state.elapsed >= total) {
                dots.forEach(dot => { dot.hidden = true; });
                select(nodes.length - 1);
                stop();
                return;
            }
            state.elapsed %= total;
            const step = Math.floor(state.elapsed / duration);
            if (nodes[step].getAttribute('aria-pressed') !== 'true') select(step);
            dots.forEach((dot, index) => { dot.hidden = index !== step; });
            const progress = (state.elapsed % duration) / duration;
            const distance = matchMedia('(prefers-reduced-motion: reduce)').matches ? 14 : progress * 30;
            dots[step].style.transform = 'translateY(' + distance + 'px)';
            state.frame = requestAnimationFrame(tick);
        }

        const action = button.dataset.processAction;
        if (action === 'play') {
            if (state.elapsed >= dots.length * duration) state.elapsed = 0;
            play.disabled = true;
            pause.disabled = false;
            state.frame = requestAnimationFrame(tick);
        } else {
            stop();
            if (action === 'pause') return;
            dots.forEach(dot => { dot.hidden = true; });
            const selected = Math.max(0, nodes.indexOf(button));
            state.elapsed = selected * duration;
            select(selected);
        }
    }

    function quiz(tool) {
        return '<div class="lesson-quiz">' + tool.questions.map(question =>
            '<fieldset data-explanation="' + escape(question.explanation) + '"><legend>' + escape(question.question) + '</legend>' +
            '<div class="lesson-options">' + question.options.map((option, index) =>
                '<button type="button" data-lesson-answer="' + (index === question.correctIndex) + '">' + escape(option) + '</button>'
            ).join('') + '</div><p class="lesson-feedback" role="status"></p></fieldset>'
        ).join('') + '</div>';
    }

    function chart(tool) {
        const max = Math.max(...tool.items.map(item => Math.abs(item.value))) || 1;
        const mixed = tool.items.some(item => item.value < 0);
        const pie = tool.chartType === 'pie';
        const colors = ['#c85043', '#3978d0', '#299668', '#925cca', '#b67819', '#168a94', '#bd478a', '#596cc3', '#527a39', '#9a5436'];
        const total = pie ? tool.items.reduce((sum, item) => sum + item.value / max, 0) : 1;
        let offset = 0;
        const slices = pie ? tool.items.map(({ value }, index) => {
            const end = offset + (value / max) / total * 100;
            const slice = colors[index] + ' ' + offset + '% ' + end + '%';
            offset = end;
            return slice;
        }) : [];
        return (pie ? '<div class="lesson-pie" aria-hidden="true" style="background:conic-gradient(' + slices.join(',') + ')"></div>' : '') +
            '<ul class="lesson-chart' + (mixed ? ' lesson-chart-signed' : '') + '">' + tool.items.map(({label, value}, index) => {
                const share = value / max / total * 100;
                const valueLabel = escape(value.toLocaleString() + (tool.unit ? ' ' + tool.unit : ''));
                const bar = '<div class="lesson-bar" aria-hidden="true"><i style="--lesson-bar:' +
                    Math.abs(share) * (mixed ? .5 : 1) + '%" class="' + (value < 0 ? 'lesson-bar-negative' : '') + '"></i></div>';
                return '<li><details><summary>' + (pie ? '<i class="lesson-swatch" style="background:' + colors[index] + '"></i>' : '') +
                    escape(label) + '<strong>' + valueLabel + '</strong></summary><p>' +
                    (pie ? share.toFixed(1) + '% of the total' : escape(tool.title || 'Value') + ' · ' + valueLabel) +
                    '</p></details>' + (pie ? '' : bar) + '</li>';
            }).join('') + '</ul>';
    }

    function comparison(tool) {
        return '<div class="lesson-table-scroll" tabindex="0" role="region" aria-label="Scrollable comparison table"><table><thead><tr>' +
            tool.columns.map((column, index) => '<th scope="col" aria-sort="none"><button type="button" data-lesson-sort="' + index +
                '">' + escape(column) + '<span aria-hidden="true">↕</span></button></th>').join('') + '</tr></thead><tbody>' +
            tool.rows.map(row => '<tr>' + row.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>').join('') +
            '</tbody></table></div>';
    }

    function simulation(tool) {
        const first = tool.samples[0];
        return '<div class="lesson-simulation" data-samples="' + escape(JSON.stringify(tool.samples)) + '" data-unit="' + escape(tool.unit) + '">' +
            '<label><span>' + escape(tool.variable) + '</span><output data-lesson-input>' + escape(first.input) +
            '</output><input data-lesson-slider type="range" min="0" max="' + (tool.samples.length - 1) + '" value="0" aria-valuetext="' +
            escape(first.input) + '"></label><div class="lesson-sim-readout"><span>' + escape(tool.output) +
            '</span><output data-lesson-output aria-live="polite">' + escape(first.value + (tool.unit ? ' ' + tool.unit : '')) +
            '</output></div><p data-lesson-detail>' + escape(first.detail) + '</p></div>';
    }

    function render(input, options = {}) {
        const tool = clean(input);
        if (!tool) return '';
        if (tool.type === 'study_sheet') {
            return studySheet.render(tool, { ...options, progress: input.progress, renderVisual: options.renderVisual || render });
        }
        let body = '';
        switch (tool.type) {
            case 'flowchart':
            case 'diagram': body = diagram(tool); break;
            case 'animated_process': body = animatedProcess(tool); break;
            case 'inline_quiz': body = quiz(tool); break;
            case 'flashcards': body = '<div class="lesson-flashcards">' + tool.cards.map(card =>
                '<details><summary>' + escape(card.front) + '</summary><p>' + escape(card.back) + '</p></details>').join('') + '</div>'; break;
            case 'sticky_notes': body = '<ul class="lesson-notes">' + tool.notes.map(note =>
                '<li>' + (note.title ? '<strong>' + escape(note.title) + '</strong>' : '') + '<p>' + escape(note.text) + '</p></li>').join('') + '</ul>'; break;
            case 'chart': body = chart(tool); break;
            case 'timeline': body = '<ol class="lesson-timeline">' + tool.events.map(event =>
                '<li><div class="lesson-date">' + escape(event.when) + '</div>' +
                (event.detail ? '<details><summary>' + escape(event.title) + '</summary><p>' + escape(event.detail) + '</p></details>'
                    : '<strong>' + escape(event.title) + '</strong>') + '</li>').join('') + '</ol>'; break;
            case 'comparison_table': body = comparison(tool); break;
            case 'simulation': body = simulation(tool); break;
        }
        return '<section class="lesson-tool"><h3>' + escape(tool.title || names[tool.type]) + '</h3>' +
            (tool.description ? '<p class="lesson-description">' + escape(tool.description) + '</p>' : '') + body + '</section>';
    }

    function answer(button) {
        const question = button.closest('fieldset');
        const correct = button.dataset.lessonAnswer === 'true';
        for (const option of question.querySelectorAll('button')) {
            if (option !== button) option.removeAttribute('data-result');
        }
        button.dataset.result = correct ? 'correct' : 'incorrect';
        question.querySelector('.lesson-feedback').textContent = correct
            ? 'Correct.' + (question.dataset.explanation ? ' ' + question.dataset.explanation : '') : 'That answer doesn’t fit. Try another.';
    }

    function sortColumn(button) {
        const table = button.closest('table'), index = Number(button.dataset.lessonSort);
        const heading = button.closest('th');
        const ascending = heading.getAttribute('aria-sort') !== 'ascending';
        const data = [...table.tBodies[0].rows];
        data.sort((a, b) => {
            const left = a.cells[index].textContent.trim(), right = b.cells[index].textContent.trim();
            const compared = left && right && Number.isFinite(Number(left)) && Number.isFinite(Number(right))
                ? Number(left) - Number(right) : left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
            return ascending ? compared : -compared;
        });
        for (const th of table.querySelectorAll('th')) {
            th.setAttribute('aria-sort', th === heading ? (ascending ? 'ascending' : 'descending') : 'none');
            th.querySelector('span').textContent = th === heading ? (ascending ? '↑' : '↓') : '↕';
        }
        table.tBodies[0].append(...data);
    }

    if (typeof document !== 'undefined') document.addEventListener('click', event => {
        const button = event.target.closest('.lesson-tool button');
        if (!button) return;
        if (button.matches('[data-sheet-action], [data-sheet-choice], [data-sheet-jump]')) studySheet?.act(button);
        if (button.hasAttribute('data-lesson-answer')) answer(button);
        if (button.hasAttribute('data-lesson-sort')) sortColumn(button);
        if (button.closest('.lesson-process')) processAction(button);
    });

    if (typeof document !== 'undefined') document.addEventListener('input', event => {
        if (!event.target.matches('.lesson-tool [data-lesson-slider]')) return;
        const slider = event.target;
        const panel = slider.closest('.lesson-simulation');
        const sample = JSON.parse(panel.dataset.samples)[Number(slider.value)];
        if (!sample) return;
        slider.setAttribute('aria-valuetext', String(sample.input));
        panel.querySelector('[data-lesson-input]').textContent = sample.input;
        panel.querySelector('[data-lesson-output]').textContent = sample.value + (panel.dataset.unit ? ' ' + panel.dataset.unit : '');
        panel.querySelector('[data-lesson-detail]').textContent = sample.detail;
    });

    const api = { clean, instruction, parse, finalize, hasPayload, render, supports: type => types.has(type) };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (typeof window !== 'undefined') window.LessonTools = api;
})();