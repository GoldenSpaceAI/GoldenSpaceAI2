'use strict';

const { parse } = require('parse5');

const blockedElements = new Set([
    'base', 'embed', 'fencedframe', 'form', 'frame', 'frameset', 'iframe',
    'link', 'object', 'portal', 'textarea'
]);
const gameplayInputs = new Set(['button', 'checkbox', 'radio', 'range', 'reset']);
const embeddedResource = /^(?:#|data:(?:image\/(?:png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+);base64,)/i;
const unsafeScript = /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|RTCPeerConnection|webkitRTCPeerConnection|RTCIceGatherer|WebTransport|PaymentRequest|indexedDB|localStorage|sessionStorage|cookieStore|serviceWorker|postMessage|SharedWorker|Worker|SharedArrayBuffer|BroadcastChannel|eval|Function)\s*(?=[(.\[])|\b(?:document\s*\.\s*cookie|(?:window\s*\.\s*)?location\s*(?:[.\[]|=)|window\s*\.\s*open\s*\(|import\s*\()/;
const contactInfo = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/|www\.|(?:\+?\d[\s().-]*){8,}/i;

function checkGame({ html, title, description }) {
    if (contactInfo.test(title) || contactInfo.test(description)) {
        return 'Remove contact details and web links from the game name and description.';
    }
    const stack = [parse(html)];
    while (stack.length) {
        const node = stack.pop();
        const attrs = Object.fromEntries((node.attrs || []).map(attr => [attr.name, attr.value]));
        if (blockedElements.has(node.tagName) || (node.tagName === 'meta' && 'http-equiv' in attrs) ||
            (node.tagName === 'input' && !gameplayInputs.has((attrs.type || '').toLowerCase())) ||
            ('contenteditable' in attrs && attrs.contenteditable.toLowerCase() !== 'false')) {
            return 'Public games can use gameplay controls only. Remove forms, editable text, and embedded web pages.';
        }
        if (node.tagName === 'script' && ('src' in attrs || /^(?:importmap|speculationrules)$/i.test(attrs.type || '') ||
            (node.childNodes || []).some(child => unsafeScript.test(child.value || '')))) {
            return 'Remove external scripts, browser data access, and network features before publishing.';
        }
        for (const [name, raw] of Object.entries(attrs)) {
            const value = raw.trim();
            if (/^(?:href|src|poster|srcset|ping|action|formaction|background|data|cite|longdesc)$/.test(name) &&
                value && !embeddedResource.test(value)) {
                return 'Public games must work offline. Remove external links and resources.';
            }
            if (/^on/.test(name) && unsafeScript.test(value)) {
                return 'Remove browser data access and network features before publishing.';
            }
        }
        stack.push(...(node.childNodes || []));
        if (node.content) stack.push(node.content);
    }
    return null;
}

module.exports = { checkGame, contactInfo };
