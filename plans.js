/**
 * GoldenoAI plans, usage caps, and OMT payment requests.
 * Persistence: Postgres (DATABASE_URL) is primary so data survives Render redeploys;
 * JSON under DATA_DIR is a local mirror / offline fallback. On boot, load PG first;
 * if PG is empty and JSON has data, migrate JSON → Postgres.
 *
 * Budgets are real model-cost USD (not plan list price), tracked from provider
 * prompt+completion tokens via pricing.js rates. Hard-stop per bucket — no borrowing.
 * Buckets:
 * - Fast: Fast / normal mode only (gpt-5-nano)
 * - ThinkShare: Thinking alone (Plus) or Thinking + Expert 4 shared (Pro/Max)
 * - Expert16: Expert 16 alone (Max only)
 * Retained $ on paid plans is margin (not usable as API budget). Chat and Studio model budgets are tracked separately.
 * Paid allotments are per 30-day period from admin approve (no auto-renew).
 * Free Fast is $0.02/day UTC midnight reset. Images count toward the same Fast bucket.
 * Talk minutes (Live / TTS voice time) are separate hard-stops: Free 1 min/UTC week;
 * paid Talk is per 30-day period. Hard-stop per bucket — no borrowing across modes/Talk.
 * When all usable paid buckets are exhausted, the account is demoted to Free.
 *
 * Logged-in users: subscriptions, usage, and payment history are keyed by u_<userId>
 * (account), not only X-Client-Id, so every device sees the same plan/history.
 * Guests remain device-local.
 *
 * Approve / upgrade stacking (per bucket $):
 * 1) Free → any paid: grant that plan's full base $ budgets.
 * 2) Higher tier (e.g. Plus→Pro, Pro→Max): keep current effective caps and ADD
 *    (newBase − oldBase) for each bucket.
 * 3) Same plan again (e.g. Max→Max): ADD another full base allotment (doubles when
 *    starting from a single allotment).
 * Effective caps are stored on the subscription as `caps` and used for enforcement.
 * Users see % used only — never $ or tokens in the public UI.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    costFromProviderUsage,
    estimateCostFromTexts,
    normalizeProvider,
    MODEL_PRICING,
    DEFAULT_PRICING
} = require('./pricing');

const OMT_DESTINATION = '81056987';
const PAID_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
const YEARLY_PERIOD_MS = 365 * 24 * 60 * 60 * 1000;
const YEARLY_PRICES = { plus: 59, pro: 115, max: 169 };

/**
 * Plan defs — priceUsd is what the user pays via OMT (wallet-to-wallet).
 * fastUsd / thinkShareUsd / expert16Usd are included model-cost budgets (USD).
 * retainedUsd is platform margin (not usable). Mode flags gate Thinking / Expert.
 * talkMinutes is Live/TTS voice time (hard-stop; users see % only).
 * Free Fast is a small daily allowance; paid buckets are per 30-day period.
 */
const PLAN_DEFS = {
    free: {
        id: 'free',
        label: 'Free',
        priceUsd: 0,
        fastUsd: 0.02,
        thinkShareUsd: 0,
        expert16Usd: 0,
        chatUsd: 0.01,
        studioUsd: 0.01,
        retainedUsd: 0,
        imagesPerDay: 5,
        imagineSearchesPerDay: 2,
        imagineImagesPerDay: 20,
        imagineVideosPerDay: 10,
        talkMinutes: 1,
        talkPeriod: 'weekly',
        fastPeriod: 'daily',
        allowThinking: false,
        allowExpert4: false,
        allowExpert16: false
    },
    plus: {
        id: 'plus',
        label: 'Plus',
        priceUsd: 5,
        fastUsd: 1.45,
        thinkShareUsd: 1.45,
        expert16Usd: 0,
        chatUsd: 1.45,
        studioUsd: 1.45,
        retainedUsd: 2,
        imagesPerDay: 10,
        imagineSearchesPerDay: 10,
        imagineImagesPerDay: 100,
        imagineVideosPerDay: 50,
        talkMinutes: 5,
        talkPeriod: 'period',
        fastPeriod: 'period',
        allowThinking: true,
        allowExpert4: false,
        allowExpert16: false
    },
    pro: {
        id: 'pro',
        label: 'Pro',
        priceUsd: 10,
        fastUsd: 3.80,
        thinkShareUsd: 3,
        expert16Usd: 0,
        chatUsd: 3.40,
        studioUsd: 3.40,
        retainedUsd: 3,
        imagesPerDay: 20,
        imagineSearchesPerDay: 45,
        imagineImagesPerDay: 300,
        imagineVideosPerDay: 150,
        talkMinutes: 10,
        talkPeriod: 'period',
        fastPeriod: 'period',
        allowThinking: true,
        allowExpert4: true,
        allowExpert16: false
    },
    max: {
        id: 'max',
        label: 'Max',
        priceUsd: 15,
        fastUsd: 5.60,
        thinkShareUsd: 3,
        expert16Usd: 3,
        chatUsd: 5.80,
        studioUsd: 5.80,
        retainedUsd: 3,
        imagesPerDay: 30,
        imagineSearchesPerDay: 75,
        imagineImagesPerDay: 500,
        imagineVideosPerDay: 250,
        talkMinutes: 20,
        talkPeriod: 'period',
        fastPeriod: 'period',
        allowThinking: true,
        allowExpert4: true,
        allowExpert16: true
    },
    custom: {
        id: 'custom',
        label: 'Custom',
        priceUsd: 2,
        fastUsd: 1,
        thinkShareUsd: 0,
        expert16Usd: 0,
        chatUsd: 1,
        studioUsd: 0,
        retainedUsd: 0,
        imagesPerDay: 5,
        imagineSearchesPerDay: 2,
        imagineImagesPerDay: 20,
        imagineVideosPerDay: 10,
        talkMinutes: 1,
        talkPeriod: 'period',
        fastPeriod: 'period',
        allowThinking: true,
        allowExpert4: true,
        allowExpert16: true
    }
};

const FREE_MEDIA_WELCOME_CREDITS = 20;
const SHARED_AI_CREDITS_CUTOFF = Date.parse('2026-12-12T17:15:00Z');
const SHARED_AI_CREDITS_ENABLED = process.env.SHARED_AI_CREDITS !== 'false';

const PLAN_RANK = { free: 0, plus: 1, pro: 2, max: 3, custom: 1 };
const CUSTOM_MODEL_ACCESS_FEES = { thinking: 2.50, expert4: 3.50, expert16: 7.00 };
const CUSTOM_MODEL_USAGE = { thinking: 1.00, expert4: 2.50, expert16: 5.00 };
const CUSTOM_ALL_MODELS_FEE = 12.00;
const CUSTOM_BASE_FEE = 1.00;
const CUSTOM_EXPIRY_MARKUP = { '30d': 0, '1y': 0.10, never: 0.20 };
const OFFICE_DOCUMENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const OFFICE_DOCUMENT_CAPS = { free: 2, plus: 5, pro: 10, max: 0 }; // zero means unlimited

function roundUsd(n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x <= 0) return 0;
    return Math.round(x * 1e8) / 1e8;
}

function cloneCaps(c) {
    const src = c && typeof c === 'object' ? c : {};
    // Migrate legacy message-count caps → $ budgets using plan base if needed
    let fastUsd = src.fastUsd;
    let thinkShareUsd = src.thinkShareUsd;
    let expert16Usd = src.expert16Usd;
    // Prior single "other" pool → ThinkShare (Expert16 starts at 0 unless set)
    if (thinkShareUsd == null && src.otherUsd != null) {
        thinkShareUsd = src.otherUsd;
    }
    if (fastUsd == null && (src.fastPerDay != null || src.thinkingPerPeriod != null)) {
        // Legacy shape: cannot convert 1:1; caller should prefer capsFromPlanId.
        fastUsd = 0;
        thinkShareUsd = 0;
        expert16Usd = 0;
    }
    const result = {
        fastUsd: roundUsd(Math.max(0, Number(fastUsd) || 0)),
        thinkShareUsd: roundUsd(Math.max(0, Number(thinkShareUsd) || 0)),
        expert16Usd: roundUsd(Math.max(0, Number(expert16Usd) || 0))
    };
    if (src.thinkingUsd != null) result.thinkingUsd = roundUsd(Math.max(0, Number(src.thinkingUsd) || 0));
    if (src.expert4Usd != null) result.expert4Usd = roundUsd(Math.max(0, Number(src.expert4Usd) || 0));
    if (src.chatUsd != null) result.chatUsd = roundUsd(Math.max(0, Number(src.chatUsd) || 0));
    if (src.studioUsd != null) result.studioUsd = roundUsd(Math.max(0, Number(src.studioUsd) || 0));
    return result;
}

function capsFromPlanId(planId) {
    const def = PLAN_DEFS[planId] || PLAN_DEFS.free;
    return cloneCaps({
        fastUsd: def.fastUsd,
        thinkShareUsd: def.thinkShareUsd,
        expert16Usd: def.expert16Usd,
        chatUsd: def.chatUsd,
        studioUsd: def.studioUsd
    });
}

function addCaps(a, b) {
    const x = cloneCaps(a);
    const y = cloneCaps(b);
    const result = {
        fastUsd: roundUsd(x.fastUsd + y.fastUsd),
        thinkShareUsd: roundUsd(x.thinkShareUsd + y.thinkShareUsd),
        expert16Usd: roundUsd(x.expert16Usd + y.expert16Usd)
    };
    if (x.chatUsd != null || y.chatUsd != null) result.chatUsd = roundUsd((x.chatUsd || 0) + (y.chatUsd || 0));
    if (x.studioUsd != null || y.studioUsd != null) result.studioUsd = roundUsd((x.studioUsd || 0) + (y.studioUsd || 0));
    return result;
}

/** Difference of base plan defs (new − old), floored at 0 per bucket. */
function deltaCaps(newPlanId, oldPlanId) {
    const n = capsFromPlanId(newPlanId);
    const o = capsFromPlanId(oldPlanId);
    const result = {
        fastUsd: roundUsd(Math.max(0, n.fastUsd - o.fastUsd)),
        thinkShareUsd: roundUsd(Math.max(0, n.thinkShareUsd - o.thinkShareUsd)),
        expert16Usd: roundUsd(Math.max(0, n.expert16Usd - o.expert16Usd))
    };
    if (n.chatUsd != null || o.chatUsd != null) result.chatUsd = roundUsd(Math.max(0, (n.chatUsd || 0) - (o.chatUsd || 0)));
    if (n.studioUsd != null || o.studioUsd != null) result.studioUsd = roundUsd(Math.max(0, (n.studioUsd || 0) - (o.studioUsd || 0)));
    return result;
}

function defWithCaps(planId, caps) {
    const base = PLAN_DEFS[planId] || PLAN_DEFS.free;
    if (!caps) return Object.assign({}, base);
    const c = cloneCaps(caps);
    return {
        id: base.id,
        label: base.label,
        priceUsd: base.priceUsd,
        fastUsd: c.fastUsd,
        thinkShareUsd: c.thinkShareUsd,
        expert16Usd: c.expert16Usd,
        thinkingUsd: c.thinkingUsd != null ? c.thinkingUsd : base.thinkingUsd,
        expert4Usd: c.expert4Usd != null ? c.expert4Usd : base.expert4Usd,
        chatUsd: c.chatUsd != null ? c.chatUsd : base.chatUsd,
        studioUsd: c.studioUsd != null ? c.studioUsd : base.studioUsd,
        retainedUsd: base.retainedUsd || 0,
        imagesPerDay: Number(base.imagesPerDay) || 0,
        talkMinutes: Number(base.talkMinutes) || 0,
        talkPeriod: base.talkPeriod || (base.id === 'free' ? 'weekly' : 'period'),
        fastPeriod: base.fastPeriod,
        allowThinking: c.thinkingUsd != null ? c.thinkingUsd > 0 : !!base.allowThinking,
        allowExpert4: c.expert4Usd != null ? c.expert4Usd > 0 : !!base.allowExpert4,
        allowExpert16: c.expert16Usd != null ? c.expert16Usd > 0 : !!base.allowExpert16
    };
}

function isLegacyCaps(caps) {
    if (!caps || typeof caps !== 'object') return false;
    if (caps.fastUsd != null || caps.thinkShareUsd != null || caps.otherUsd != null || caps.expert16Usd != null) {
        return false;
    }
    return caps.fastPerDay != null || caps.thinkingPerPeriod != null ||
        caps.expert4PerPeriod != null || caps.expert16PerPeriod != null;
}

/**
 * Migrate stacked legacy message caps → approximate $ caps by scale vs base plan.
 */
function migrateLegacyCaps(planId, legacy) {
    const baseMsg = {
        free: { fast: 50, think: 0, e16: 0 },
        plus: { fast: 120, think: 40, e16: 0 },
        pro: { fast: 200, think: 80 + 40, e16: 0 },
        max: { fast: 300, think: 120 + 60, e16: 15 }
    };
    const base$ = capsFromPlanId(planId);
    const bm = baseMsg[planId] || baseMsg.free;
    const lf = Number(legacy.fastPerDay) || 0;
    const lt = (Number(legacy.thinkingPerPeriod) || 0) + (Number(legacy.expert4PerPeriod) || 0);
    const le = Number(legacy.expert16PerPeriod) || 0;
    const fastScale = bm.fast > 0 ? lf / bm.fast : 1;
    const thinkScale = bm.think > 0 ? lt / bm.think : (lt > 0 ? 1 : 0);
    const e16Scale = bm.e16 > 0 ? le / bm.e16 : (le > 0 ? 1 : 0);
    return {
        fastUsd: roundUsd(base$.fastUsd * Math.max(0, fastScale)),
        thinkShareUsd: roundUsd(base$.thinkShareUsd * Math.max(0, thinkScale)),
        expert16Usd: roundUsd(base$.expert16Usd * Math.max(0, e16Scale))
    };
}

function modesForPlan(planId, customPlan) {
    const def = PLAN_DEFS[planId] || PLAN_DEFS.free;
    const selected = customPlan && customPlan.models ? customPlan.models : null;
    return {
        fast: true,
        thinking: selected ? !!selected.thinking : !!def.allowThinking,
        expert4: selected ? !!selected.expert4 : !!def.allowExpert4,
        expert16: selected ? !!selected.expert16 : !!def.allowExpert16
    };
}

function getProductPricingContext() {
    return {
        mediaTools: {
            freeCredits: 'Free: 10 AI credits every month and ' + FREE_MEDIA_WELCOME_CREDITS + ' Media credits once, which do not renew. Images only.',
            Plus: 'Video with the Lite model up to 720p and 15 seconds. 3D models without texture.',
            Pro: 'Everything in Plus, 1080p video up to 30 seconds, and 3D models with texture.',
            Max: 'Everything in Pro, the Heavy video model, and videos up to 60 seconds.',
            note: 'Media credits are the only limit on how many images and videos can be made.'
        },
        plans: Object.fromEntries(['plus', 'pro', 'max'].map(id => [PLAN_DEFS[id].label, {
            usdPer30Days: PLAN_DEFS[id].priceUsd,
            usdPerYear: YEARLY_PRICES[id]
        }])),
        customPlan: {
            baseFeeUsd: CUSTOM_BASE_FEE,
            modelPricesUsd: {fast:0,thinking:2,expert4:4,expert16:5},
            expiryFeesPercent: Object.fromEntries(Object.entries(CUSTOM_EXPIRY_MARKUP).map(([term,rate])=>[term,Math.round(rate*100)])),
            expiryFeesChargedAtCheckout: true
        },
        customAndCreditPurchaseTotalUsd: { min: 2, max: 200 }
    };
}

function priceStudioCredits(selection = {}, feeOnUsage = false) {
    const studio = Number(selection.studio);
    const media = Number(selection.media);
    const expiry = selection.expiry;
    if (![studio, media].every(value => Number.isInteger(value) && value >= 0 && value <= 10000) ||
        studio + media === 0 || !Object.hasOwn(CUSTOM_EXPIRY_MARKUP, expiry)) {
        return { ok: false, error: 'Choose valid Studio AI and Media credit amounts and an expiry.' };
    }
    const marginCents = Math.round((studio + media) * CUSTOM_EXPIRY_MARKUP[expiry]);
    const gross = studio + media;
    const fees = CUSTOM_BASE_FEE * 100 + marginCents;
    const amountUsd = (feeOnUsage ? gross : gross + fees) / 100;
    if (amountUsd < 2 || amountUsd > 200) return { ok: false, error: 'A Studio credits order must total between $2 and $200.' };
    if (!feeOnUsage) return { ok: true, studio, media, expiry, amountUsd };
    const service = gross - fees;
    const studioService = Math.round(service * studio / gross);
    const mediaService = service - studioService;
    if ((studio && !studioService) || (media && !mediaService)) return { ok: false, error: 'Increase the credit amount for each balance you select.' };
    return { ok: true, studio, media, expiry, amountUsd, feeOnUsage: true, studioService, mediaService };
}

function distributeUsageFee(cents, fee) {
    const total = Object.values(cents).reduce((sum, n) => sum + n, 0);
    let running = 0;
    let applied = 0;
    return Object.fromEntries(Object.entries(cents).map(([bucket, n]) => {
        running += n;
        const next = Math.round(fee * running / total);
        const available = n - (next - applied);
        applied = next;
        return [bucket, available];
    }));
}

function priceCreditCustomPlan(selection = {}) {
    const aiCredits=Number(selection.aiCredits ?? 0);
    const mediaCredits=Number(selection.mediaCredits ?? 0);
    if (![aiCredits,mediaCredits].every(n=>Number.isInteger(n)&&n>=0&&n<=10000)||aiCredits+mediaCredits===0) {
        return {ok:false,error:'Enter whole credit quantities and select at least one AI or Media credit.'};
    }
    const expiry=String(selection.expiry||'30d');
    if(!Object.prototype.hasOwnProperty.call(CUSTOM_EXPIRY_MARKUP,expiry))return {ok:false,error:'Choose a credit expiry.'};
    const modelPrices={thinking:2,expert4:4,expert16:5};
    const models=Object.fromEntries(Object.keys(modelPrices).map(model=>[model,selection.models?.[model]===true]));
    const accessUsd=Object.keys(modelPrices).reduce((sum,model)=>sum+(models[model]?modelPrices[model]:0),0);
    const creditCents=aiCredits+mediaCredits;
    const feeCents=Math.round(creditCents*CUSTOM_EXPIRY_MARKUP[expiry]);
    const amountUsd=(CUSTOM_BASE_FEE*100+accessUsd*100+creditCents+feeCents)/100;
    if(amountUsd>200)return {ok:false,error:'The maximum custom plan total is $200.00.'};
    const studioCreditsUsd=aiCredits/100,mediaCreditsUsd=mediaCredits/100;
    return {
        ok:true,priceVersion:'credits-v2',models,aiCredits,mediaCredits,expiry,
        baseFeeUsd:CUSTOM_BASE_FEE,accessUsd,studioCreditsUsd,mediaCreditsUsd,
        expiryMarkupUsd:feeCents/100,amountUsd,
        caps:{fastUsd:0,thinkShareUsd:0,expert16Usd:0,chatUsd:0,studioUsd:studioCreditsUsd}
    };
}

function priceCustomPlan(selection = {}, legacy = false, feeOnUsage = false) {
    const modelSelection = selection.models && typeof selection.models === 'object' ? selection.models : selection;
    const models = {
        thinking: !!modelSelection.thinking,
        expert4: !!modelSelection.expert4,
        expert16: !!modelSelection.expert16
    };
    const allSelected = models.thinking && models.expert4 && models.expert16;
    const accessUsd = allSelected
        ? CUSTOM_ALL_MODELS_FEE
        : (models.thinking ? (legacy ? 1.50 : CUSTOM_MODEL_ACCESS_FEES.thinking) : 0) +
          (models.expert4 ? CUSTOM_MODEL_ACCESS_FEES.expert4 : 0) +
          (models.expert16 ? CUSTOM_MODEL_ACCESS_FEES.expert16 : 0);
    const extraCount = Math.max(0, Math.min(19, Math.floor(Number(selection.extraCount) || 0)));
    // Extra chat packs are a shared allowance across every AI model selected on this plan.
    const extraModel = 'shared';
    const studioCreditsUsd = Math.round(Math.max(0, Math.min(100, Number(selection.studioCreditsUsd) || 0)) * 100) / 100;
    const mediaCreditsUsd = Math.round(Math.max(0, Math.min(100, Number(selection.mediaCreditsUsd) || 0)) * 100) / 100;
    const expiry = ['30d', '1y', 'never'].includes(selection.expiry) ? selection.expiry : '30d';
    const budgets = {
        fastUsd: 1,
        thinkingUsd: models.thinking ? CUSTOM_MODEL_USAGE.thinking : 0,
        expert4Usd: models.expert4 ? CUSTOM_MODEL_USAGE.expert4 : 0,
        expert16Usd: models.expert16 ? CUSTOM_MODEL_USAGE.expert16 : 0
    };
    budgets.customChatExtraUsd = extraCount * 4;
    budgets.thinkShareUsd = budgets.thinkingUsd + budgets.expert4Usd;
    budgets.chatUsd = budgets.fastUsd + budgets.thinkShareUsd + budgets.expert16Usd + budgets.customChatExtraUsd;
    budgets.studioUsd = studioCreditsUsd;
    const creditsUsd = studioCreditsUsd + mediaCreditsUsd;
    const expiryMarkupUsd = Math.round(creditsUsd * CUSTOM_EXPIRY_MARKUP[expiry] * 100) / 100;
    const initialModelBudgetUsd = (models.thinking ? CUSTOM_MODEL_USAGE.thinking : 0) +
        (models.expert4 ? CUSTOM_MODEL_USAGE.expert4 : 0) +
        (models.expert16 ? CUSTOM_MODEL_USAGE.expert16 : 0);
    const extraUsagePriceUsd = extraCount * 5;
    const baseFeeUsd = CUSTOM_BASE_FEE;
    const subtotal = Math.round((1 + accessUsd + extraUsagePriceUsd + creditsUsd) * 100) / 100;
    const amountUsd = feeOnUsage ? Math.max(2, subtotal) :
        Math.round((baseFeeUsd + subtotal + (legacy ? initialModelBudgetUsd : 0) + expiryMarkupUsd) * 100) / 100;
    let studioService, mediaService;
    if (feeOnUsage) {
        const expiryFee = Math.round(expiryMarkupUsd * 100);
        const studioExpiryFee = creditsUsd ? Math.round(expiryFee * studioCreditsUsd / creditsUsd) : 0;
        const funded = distributeUsageFee({
            fast: 100,
            thinking: Math.round(budgets.thinkingUsd * 100),
            expert4: Math.round(budgets.expert4Usd * 100),
            expert16: Math.round(budgets.expert16Usd * 100),
            extra: Math.round(budgets.customChatExtraUsd * 100),
            studio: Math.round(studioCreditsUsd * 100) - studioExpiryFee,
            media: Math.round(mediaCreditsUsd * 100) - (expiryFee - studioExpiryFee)
        }, Math.round(Math.max(0, baseFeeUsd - (amountUsd - subtotal)) * 100));
        studioService = funded.studio;
        mediaService = funded.media;
        if ((studioCreditsUsd && !studioService) || (mediaCreditsUsd && !mediaService) || funded.fast <= 0) {
            return { ok: false, error: 'Increase the plan usage or credit amount.' };
        }
        budgets.fastUsd = funded.fast / 100;
        budgets.thinkingUsd = funded.thinking / 100;
        budgets.expert4Usd = funded.expert4 / 100;
        budgets.expert16Usd = funded.expert16 / 100;
        budgets.customChatExtraUsd = funded.extra / 100;
        budgets.thinkShareUsd = budgets.thinkingUsd + budgets.expert4Usd;
        budgets.chatUsd = budgets.fastUsd + budgets.thinkShareUsd + budgets.expert16Usd + budgets.customChatExtraUsd;
    }
    if (amountUsd < 2 || amountUsd > 200) return { ok: false, error: 'A custom plan must total between $2 and $200.' };
    return {
        ok: true,
        models,
        baseFeeUsd,
        accessUsd: Math.round(accessUsd * 100) / 100,
        budgets,
        extraModel,
        extraCount,
        extraUsagePriceUsd,
        customChatExtraUsd: budgets.customChatExtraUsd,
        studioCreditsUsd,
        mediaCreditsUsd,
        expiry,
        expiryMarkupUsd,
        amountUsd,
        ...(feeOnUsage ? {feeOnUsage, studioService, mediaService} : {}),
        caps: {
            fastUsd: budgets.fastUsd,
            thinkShareUsd: budgets.thinkShareUsd,
            expert16Usd: budgets.expert16Usd,
            thinkingUsd: budgets.thinkingUsd,
            expert4Usd: budgets.expert4Usd,
            chatUsd: budgets.chatUsd,
            studioUsd: budgets.studioUsd
        }
    };
}

/**
 * Compute stacked caps when approving a paid plan purchase.
 * @param {object|null} currentSub - active subscription (or null/free)
 * @param {string} newPlanId - purchased plan id
 * @returns {{ mode, plan, fromPlan, toPlan, capsBefore, capsDelta, capsAfter }}
 */
function computeStackOnApprove(currentSub, newPlanId) {
    const toPlan = String(newPlanId || '').toLowerCase();
    if (!PLAN_DEFS[toPlan] || toPlan === 'free') {
        return null;
    }
    const ends = currentSub ? Date.parse(currentSub.endsAt || 0) : NaN;
    const activePaid = !!(
        currentSub &&
        currentSub.plan &&
        currentSub.plan !== 'free' &&
        Number.isFinite(ends) &&
        Date.now() < ends
    );
    const fromPlan = activePaid ? String(currentSub.plan).toLowerCase() : 'free';
    let before;
    if (activePaid) {
        if (currentSub.caps && isLegacyCaps(currentSub.caps)) {
            before = migrateLegacyCaps(fromPlan, currentSub.caps);
        } else if (currentSub.caps) {
            before = cloneCaps(currentSub.caps);
            // If migration left zeros, fall back to plan base
            if (before.fastUsd <= 0 && before.thinkShareUsd <= 0 && before.expert16Usd <= 0) {
                before = capsFromPlanId(fromPlan);
            }
        } else {
            before = capsFromPlanId(fromPlan);
        }
    } else {
        before = capsFromPlanId('free');
    }
    const newBase = capsFromPlanId(toPlan);
    const fromRank = PLAN_RANK[fromPlan] || 0;
    const toRank = PLAN_RANK[toPlan] || 0;

    let mode;
    let plan;
    let delta;
    let after;

    if (!activePaid || fromPlan === 'free' || fromRank === 0) {
        mode = 'grant_full';
        plan = toPlan;
        delta = cloneCaps(newBase);
        after = cloneCaps(newBase);
    } else if (toPlan === fromPlan) {
        mode = 'same_stack';
        plan = toPlan;
        delta = cloneCaps(newBase);
        after = addCaps(before, newBase);
    } else if (toRank > fromRank) {
        mode = 'upgrade_delta';
        plan = toPlan;
        delta = deltaCaps(toPlan, fromPlan);
        after = addCaps(before, delta);
    } else {
        mode = 'lower_stack';
        plan = fromPlan;
        delta = cloneCaps(newBase);
        after = addCaps(before, newBase);
    }

    return {
        mode,
        plan,
        fromPlan,
        toPlan,
        capsBefore: before,
        capsDelta: delta,
        capsAfter: after
    };
}

function utcDayKey(d = new Date()) {
    return d.toISOString().slice(0, 10);
}

/** ISO-like UTC week key (YYYY-Www) for Free Talk reset. */
function utcWeekKey(d = new Date()) {
    const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
    return date.getUTCFullYear() + '-W' + String(weekNo).padStart(2, '0');
}

/**
 * Estimate spoken seconds for Live/TTS from text + playback speed.
 * ~15 chars/sec at speed 1.0 (≈150 wpm). Minimum 0.5s.
 */
function estimateTalkSeconds(text, speed) {
    const s = Number(speed);
    const spd = Number.isFinite(s) && s > 0 ? Math.max(0.25, Math.min(4, s)) : 1;
    const chars = String(text || '').length;
    if (chars <= 0) return 0;
    const raw = chars / 15 / spd;
    return Math.max(0.5, Math.round(raw * 100) / 100);
}

function emptyStore() {
    return {
        subscriptions: {},
        phoneIndex: {},
        usage: {},
        siteVisitors: {},
        guestMessagesSent: 0,
        payments: [],
        creditGrants: {},
        accountRestrictions: {},
        credits: {},
        memoryMediaLedger: {},
        feedback: [],
        geoCache: {},
        settings: {
            paused: false,
            pausedAt: null,
            pausedBy: null,
            pauseUntil: null,
            pauseMessage: ''
        }
    };
}

function normalizeSurface(surface) {
    return String(surface || '').toLowerCase() === 'studio' ? 'studio' : 'chat';
}
function surfaceCap(def, surface) {
    const key = normalizeSurface(surface) + 'Usd';
    return def && def[key] != null ? roundUsd(def[key]) : null;
}
function surfaceSpend(u, surface) {
    if (!u || typeof u !== 'object') return 0;
    return roundUsd(Number(u[normalizeSurface(surface) + 'SpendUsd']) || 0);
}

function poolForKind(kind) {
    if (kind === 'fast') return 'fast';
    if (kind === 'thinking' || kind === 'expert4' || kind === 'thinkShare' || kind === 'other') return 'thinkShare';
    if (kind === 'expert16') return 'expert16';
    return null;
}


function thinkShareUsed(u) {
    if (!u || typeof u !== 'object') return 0;
    if (u.thinkShareSpendUsd != null) return roundUsd(Number(u.thinkShareSpendUsd) || 0);
    return roundUsd(Number(u.otherSpendUsd) || 0);
}

function expert16Used(u) {
    if (!u || typeof u !== 'object') return 0;
    return roundUsd(Number(u.expert16SpendUsd) || 0);
}


function rollImageDay(u, day) {
    if (!u || typeof u !== 'object') return u;
    if (u.imagesToday == null) u.imagesToday = 0;
    if (!u.imageDay || u.imageDay !== day) {
        u.imageDay = day;
        u.imagesToday = 0;
    }
    return u;
}

/**
 * Roll Talk seconds for Free (UTC week) or paid (30-day period key).
 * Talk is Live/TTS voice time — hard-stop, no borrow from mode $ buckets.
 */
function rollTalkPeriod(u, planId, periodStartsAt) {
    if (!u || typeof u !== 'object') return u;
    if (u.talkSecondsUsed == null) u.talkSecondsUsed = 0;
    const isFree = !planId || planId === 'free';
    const key = isFree
        ? ('week:' + utcWeekKey())
        : ('period:' + (periodStartsAt || 'none'));
    if (!u.talkPeriodKey || u.talkPeriodKey !== key) {
        u.talkPeriodKey = key;
        u.talkSecondsUsed = 0;
    }
    return u;
}

function createPlansStore(dataDir, options = {}) {
    const filePath = path.join(dataDir, 'plans.json');
    const getPool = typeof options.getPool === 'function' ? options.getPool : () => null;
    let cache = null;
    let writeTimer = null;
    let pgSchemaReady = false;
    let pgSchemaPromise = null;
    let pgPersistTimer = null;
    let pgWriteQueue = Promise.resolve();
    let persistenceSource = 'uninitialized';
    let pgEnabled = false;

    function normalizeSettings(src) {
        const s = src && typeof src === 'object' ? src : {};
        return {
            paused: !!s.paused,
            pausedAt: s.pausedAt ? String(s.pausedAt) : null,
            pausedBy: s.pausedBy ? String(s.pausedBy) : null,
            pauseUntil: s.pauseUntil ? String(s.pauseUntil) : null,
            pauseMessage: s.pauseMessage ? String(s.pauseMessage).slice(0, 500) : ''
        };
    }

    function normalizeStore(parsed) {
        const src = parsed && typeof parsed === 'object' ? parsed : {};
        return {
            subscriptions: src.subscriptions && typeof src.subscriptions === 'object' ? src.subscriptions : {},
            phoneIndex: src.phoneIndex && typeof src.phoneIndex === 'object' ? src.phoneIndex : {},
            usage: src.usage && typeof src.usage === 'object' ? src.usage : {},
            siteVisitors: src.siteVisitors && typeof src.siteVisitors === 'object' ? src.siteVisitors : {},
            guestMessagesSent: Number.isSafeInteger(src.guestMessagesSent) && src.guestMessagesSent >= 0 ? src.guestMessagesSent : 0,
            payments: Array.isArray(src.payments) ? src.payments : [],
            creditGrants: src.creditGrants && typeof src.creditGrants === "object" && !Array.isArray(src.creditGrants) ? src.creditGrants : {},
            accountRestrictions: src.accountRestrictions && typeof src.accountRestrictions === 'object' ? src.accountRestrictions : {},
            memoryMediaLedger: src.memoryMediaLedger && typeof src.memoryMediaLedger === 'object' ? src.memoryMediaLedger : {},
            credits: src.credits && typeof src.credits === 'object' ? src.credits : {},
            feedback: Array.isArray(src.feedback) ? src.feedback : [],
            geoCache: src.geoCache && typeof src.geoCache === 'object' ? src.geoCache : {},
            settings: normalizeSettings(src.settings)
        };
    }

    function storeHasData(store) {
        if (!store) return false;
        const settings = store.settings || {};
        return Object.keys(store.subscriptions || {}).length > 0 ||
            Object.keys(store.usage || {}).length > 0 ||
            Object.keys(store.credits || {}).length > 0 ||
            Object.keys(store.siteVisitors || {}).length > 0 ||
            store.guestMessagesSent > 0 ||
            Object.keys(store.phoneIndex || {}).length > 0 ||
            (Array.isArray(store.payments) && store.payments.length > 0) ||
            Object.keys(store.creditGrants || {}).length > 0 ||
            (Array.isArray(store.feedback) && store.feedback.length > 0) ||
            !!settings.paused ||
            !!settings.pausedAt;
    }

    function ensureDir() {
        try {
            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
        } catch (e) {
            console.error('plans DATA_DIR error:', e.message);
        }
    }

    function readFromFile() {
        ensureDir();
        try {
            if (!fs.existsSync(filePath)) {
                return emptyStore();
            }
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw || '{}') || {};
            return normalizeStore(parsed);
        } catch (e) {
            console.error('plans.json read error:', e.message);
            return emptyStore();
        }
    }

    function writeFileSync() {
        ensureDir();
        try {
            const tmp = filePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(cache || emptyStore(), null, 2));
            fs.renameSync(tmp, filePath);
        } catch (e) {
            console.error('plans.json write error:', e.message);
        }
    }

    async function ensurePgSchema() {
        const p = getPool();
        if (!p) return false;
        if (pgSchemaReady) return true;
        if (pgSchemaPromise) return pgSchemaPromise;
        pgSchemaPromise = (async () => {
            const client = await p.connect();
            try {
                await client.query(`
                    CREATE TABLE IF NOT EXISTS plans_store (
                        id TEXT PRIMARY KEY,
                        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
                        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                `);
                pgSchemaReady = true;
                pgEnabled = true;
                return true;
            } catch (e) {
                console.error('plans_store schema error:', e.message);
                pgSchemaReady = false;
                pgEnabled = false;
                return false;
            } finally {
                client.release();
                pgSchemaPromise = null;
            }
        })();
        return pgSchemaPromise;
    }

    async function loadFromPostgres() {
        const p = getPool();
        if (!p) return null;
        const ok = await ensurePgSchema();
        if (!ok) return null;
        try {
            const r = await p.query(
                `SELECT payload FROM plans_store WHERE id = 'main' LIMIT 1`
            );
            if (!r.rows[0]) return null;
            return normalizeStore(r.rows[0].payload);
        } catch (e) {
            console.error('plans_store read error:', e.message);
            return null;
        }
    }

    function enqueuePgWrite(task) {
        const result = pgWriteQueue.then(task);
        pgWriteQueue = result.catch(() => {});
        return result;
    }

    function writePgSnapshot(client) {
        return client.query(
            `INSERT INTO plans_store (id, payload, updated_at)
             VALUES ('main', $1::jsonb, NOW())
             ON CONFLICT (id) DO UPDATE SET
               payload = EXCLUDED.payload,
               updated_at = NOW()`,
            [JSON.stringify(cache || emptyStore())]
        );
    }

    async function saveToPostgres() {
        const p = getPool();
        if (!p) return false;
        const ok = await ensurePgSchema();
        if (!ok) return false;
        try {
            await enqueuePgWrite(() => writePgSnapshot(p));
            pgEnabled = true;
            return true;
        } catch (e) {
            console.error('plans_store write error:', e.message);
            return false;
        }
    }

    function schedulePgPersist() {
        if (pgPersistTimer) return;
        pgPersistTimer = setTimeout(() => {
            pgPersistTimer = null;
            saveToPostgres().catch(e => console.error('plans_store persist:', e.message));
        }, 25);
        if (typeof pgPersistTimer.unref === 'function') pgPersistTimer.unref();
    }

    async function flushAsync() {
        if (writeTimer) {
            clearTimeout(writeTimer);
            writeTimer = null;
        }
        if (pgPersistTimer) {
            clearTimeout(pgPersistTimer);
            pgPersistTimer = null;
        }
        writeFileSync();
        return await saveToPostgres();
    }

    /**
     * Boot: prefer Postgres; if empty, migrate existing JSON; always mirror to JSON.
     */
    async function initPersistence() {
        let pgStore = null;
        try {
            pgStore = await loadFromPostgres();
        } catch (e) {
            console.error('plans init PG load:', e.message);
        }

        if (pgStore && storeHasData(pgStore)) {
            cache = pgStore;
            persistenceSource = 'postgres';
            writeFileSync();
            return { source: 'postgres', migrated: 0, pg: true };
        }

        const fileStore = readFromFile();
        cache = fileStore;

        if (storeHasData(fileStore)) {
            const migrated = await saveToPostgres();
            persistenceSource = migrated ? 'json-migrated' : 'json';
            if (migrated) {
                console.log('plans: migrated JSON → Postgres (plans_store)');
            }
            return {
                source: persistenceSource,
                migrated: migrated ? 1 : 0,
                pg: !!migrated
            };
        }

        // Empty everywhere — seed Postgres row when available so later writes have a target
        cache = emptyStore();
        const seeded = await saveToPostgres();
        persistenceSource = seeded ? 'postgres-empty' : 'json-empty';
        writeFileSync();
        return { source: persistenceSource, migrated: 0, pg: !!seeded };
    }

    function read() {
        if (cache) return cache;
        cache = readFromFile();
        return cache;
    }

    function flushSync() {
        if (writeTimer) {
            clearTimeout(writeTimer);
            writeTimer = null;
        }
        writeFileSync();
        schedulePgPersist();
    }

    function scheduleWrite() {
        if (writeTimer) return;
        writeTimer = setTimeout(() => {
            writeTimer = null;
            flushSync();
        }, 50);
        if (typeof writeTimer.unref === 'function') writeTimer.unref();
    }

    function save() {
        scheduleWrite();
    }

    function getPlanDef(planId) {
        return PLAN_DEFS[planId] || PLAN_DEFS.free;
    }

    function normalizePhone(phone) {
        return String(phone || '').replace(/\D/g, '');
    }

    function isValidOmtPhone(phone) {
        const p = normalizePhone(phone);
        return p.length >= 7 && p.length <= 15;
    }

    function expireIfNeeded(deviceId) {
        const store = read();
        const sub = store.subscriptions[deviceId];
        if (!sub) return;
        const now = Date.now();
        const queued = Array.isArray(sub.queuedSubscriptions) ? sub.queuedSubscriptions.slice() : [];
        const currentActive = sub.plan && sub.plan !== 'free' && Number.isFinite(Date.parse(sub.endsAt || '')) && now < Date.parse(sub.endsAt);
        if (currentActive || sub.neverExpires === true) return;
        if (sub.plan && sub.plan !== 'free' && Date.parse(sub.endsAt || 0) > 0) {
            const phone = normalizePhone(sub.phone);
            if (phone && store.phoneIndex[phone] === deviceId) delete store.phoneIndex[phone];
        } else if ((!sub.plan || sub.plan === 'free') && queued.length === 0) {
            return;
        }
        const nextIndex = queued.findIndex(item => {
            const end = Date.parse(item && item.endsAt || '');
            return item && PLAN_DEFS[item.plan] && item.plan !== 'free' && Number.isFinite(end) && end > now && (Date.parse(item.startsAt || '') || 0) <= now;
        });
        if (nextIndex >= 0) {
            const next = queued.splice(nextIndex, 1)[0];
            const phone = normalizePhone(next.phone);
            store.subscriptions[deviceId] = Object.assign({}, next, {
                queuedSubscriptions: queued,
                activatedAt: new Date().toISOString()
            });
            if (phone) store.phoneIndex[phone] = deviceId;
        } else {
            store.subscriptions[deviceId] = {
                plan: 'free', phone: null, startsAt: null, endsAt: null,
                paymentRequestId: null, caps: null, stackMode: null,
                queuedSubscriptions: queued, expiredAt: new Date().toISOString()
            };
        }
        save();
    }

    function getEffectivePlan(deviceId) {
        expireIfNeeded(deviceId);
        const store = read();
        const sub = store.subscriptions[deviceId];
        if (!sub || !sub.plan || sub.plan === 'free') {
            return {
                plan: 'free',
                def: PLAN_DEFS.free,
                caps: capsFromPlanId('free'),
                phone: null,
                startsAt: null,
                endsAt: null,
                stackMode: null
            };
        }
        let caps;
        if (sub.caps && isLegacyCaps(sub.caps)) {
            caps = migrateLegacyCaps(sub.plan, sub.caps);
            // Persist migrated $ caps so stacking / status stay consistent
            sub.caps = caps;
            save();
        } else if (sub.caps) {
            caps = cloneCaps(sub.caps);
            if (caps.fastUsd <= 0 && caps.thinkShareUsd <= 0 && caps.expert16Usd <= 0) {
                caps = capsFromPlanId(sub.plan);
            }
        } else {
            caps = capsFromPlanId(sub.plan);
        }
        return {
            plan: sub.plan,
            def: defWithCaps(sub.plan, caps),
            caps,
            customPlan: sub.customPlan || null,
            neverExpires: sub.neverExpires === true,
            phone: sub.phone || null,
            startsAt: sub.startsAt || null,
            endsAt: sub.endsAt || null,
            paymentRequestId: sub.paymentRequestId || null,
            stackMode: sub.stackMode || null
        };
    }

    function emptyUsageRow(day, periodStartsAt) {
        const d = day || utcDayKey();
        return {
            day: d,
            periodStartsAt: periodStartsAt || null,
            fastSpendUsd: 0,
            thinkShareSpendUsd: 0,
            expert16SpendUsd: 0,
            customChatExtraSpendUsd: 0,
            chatSpendUsd: 0,
            studioSpendUsd: 0,
            // legacy alias kept for migration / admin visibility
            otherSpendUsd: 0,
            // Admin / analytics: daily + lifetime (not reset by plan period)
            spendDay: d,
            todaySpendUsd: 0,
            todayProviderReportedSpendUsd: 0,
            todayTokenRatedSpendUsd: 0,
            todayEstimatedSpendUsd: 0,
            todayTokens: 0,
            todayGrokSpendUsd: 0,
            todayOpenaiSpendUsd: 0,
            todayDeepseekSpendUsd: 0,
            totalSpendUsd: 0,
            totalProviderReportedSpendUsd: 0,
            totalTokenRatedSpendUsd: 0,
            totalEstimatedSpendUsd: 0,
            totalTokens: 0,
            totalGrokSpendUsd: 0,
            totalOpenaiSpendUsd: 0,
            totalDeepseekSpendUsd: 0,
            // legacy counters kept for migration / admin visibility
            fast: 0,
            thinking: 0,
            expert4: 0,
            expert16: 0,
            imagesToday: 0,
            imageDay: d,
            imagineDay: d,
            imagineSearchesToday: 0,
            imagineImagesToday: 0,
            imagineVideosToday: 0,
            officeDocumentExports: [],
            talkSecondsUsed: 0,
            talkPeriodKey: null,
            todayTalkSeconds: 0,
            fastHalved: false
        };
    }

    function migrateUsageTotals(u, day) {
        if (!u || typeof u !== 'object') return u;
        if (u.totalSpendUsd == null) {
            // Seed lifetime from current period pools (best-effort for pre-existing rows)
            u.totalSpendUsd = roundUsd((Number(u.fastSpendUsd) || 0) + thinkShareUsed(u) + expert16Used(u));
        }
        if (u.totalTokens == null) u.totalTokens = 0;
        if (u.totalProviderReportedSpendUsd == null) u.totalProviderReportedSpendUsd = 0;
        if (u.totalTokenRatedSpendUsd == null) u.totalTokenRatedSpendUsd = 0;
        if (u.totalEstimatedSpendUsd == null) u.totalEstimatedSpendUsd = Number(u.totalSpendUsd) || 0;
        if (u.todaySpendUsd == null) u.todaySpendUsd = 0;
        if (u.todayProviderReportedSpendUsd == null) u.todayProviderReportedSpendUsd = 0;
        if (u.todayTokenRatedSpendUsd == null) u.todayTokenRatedSpendUsd = 0;
        if (u.todayEstimatedSpendUsd == null) u.todayEstimatedSpendUsd = u.todaySpendUsd;
        if (u.todayTokens == null) u.todayTokens = 0;
        if (u.todayGrokSpendUsd == null) u.todayGrokSpendUsd = 0;
        if (u.todayOpenaiSpendUsd == null) u.todayOpenaiSpendUsd = 0;
        if (u.todayDeepseekSpendUsd == null) u.todayDeepseekSpendUsd = 0;
        if (u.totalGrokSpendUsd == null) u.totalGrokSpendUsd = 0;
        if (u.totalOpenaiSpendUsd == null) u.totalOpenaiSpendUsd = 0;
        if (u.totalDeepseekSpendUsd == null) u.totalDeepseekSpendUsd = 0;
        if (u.todayTalkSeconds == null) u.todayTalkSeconds = 0;
        if (!u.spendDay) u.spendDay = u.day || day || utcDayKey();
        return u;
    }

    function rollDailySpendCounters(u, day) {
        migrateUsageTotals(u, day);
        if (u.spendDay !== day) {
            u.spendDay = day;
            u.todaySpendUsd = 0;
            u.todayProviderReportedSpendUsd = 0;
            u.todayTokenRatedSpendUsd = 0;
            u.todayEstimatedSpendUsd = 0;
            u.todayTokens = 0;
            u.todayGrokSpendUsd = 0;
            u.todayOpenaiSpendUsd = 0;
            u.todayDeepseekSpendUsd = 0;
            u.todayTalkSeconds = 0;
        }
        return u;
    }

    /** Read-only admin snapshot of today + lifetime spend (tokens + USD). */
    function adminUsageSnapshot(ownerKey) {
        const store = read();
        const day = utcDayKey();
        const u = (ownerKey && store.usage[ownerKey]) || null;
        let imaginePlan = 'free';
        try { if (ownerKey) imaginePlan = getEffectivePlan(ownerKey).plan || 'free'; } catch (_) {}
        const imagineDef = PLAN_DEFS[imaginePlan] || PLAN_DEFS.free;
        const imagineToday = !!u && u.imagineDay === day;
        const imagineAdminUsage = {
            imagineSearchesToday: imagineToday ? (Number(u.imagineSearchesToday) || 0) : 0,
            imagineSearchesCap: Number(imagineDef.imagineSearchesPerDay) || 0,
            imagineImagesToday: imagineToday ? (Number(u.imagineImagesToday) || 0) : 0,
            imagineImagesCap: Number(imagineDef.imagineImagesPerDay) || 0,
            imagineVideosToday: imagineToday ? (Number(u.imagineVideosToday) || 0) : 0,
            imagineVideosCap: Number(imagineDef.imagineVideosPerDay) || 0
        };
        if (!u) {
            return {
                ...imagineAdminUsage,
                todayTokens: 0,
                todaySpendUsd: 0,
                todayProviderReportedSpendUsd: 0,
                todayTokenRatedSpendUsd: 0,
                todayEstimatedSpendUsd: 0,
                todayGrokSpendUsd: 0,
                todayOpenaiSpendUsd: 0,
                todayDeepseekSpendUsd: 0,
                totalTokens: 0,
                totalSpendUsd: 0,
                totalProviderReportedSpendUsd: 0,
                totalTokenRatedSpendUsd: 0,
                totalEstimatedSpendUsd: 0,
                totalGrokSpendUsd: 0,
                totalOpenaiSpendUsd: 0,
                totalDeepseekSpendUsd: 0,
                periodFastSpendUsd: 0,
                periodThinkShareSpendUsd: 0,
                periodExpert16SpendUsd: 0,
                periodOtherSpendUsd: 0,
                todayTalkSeconds: 0,
                talkSecondsUsed: 0,
                talkCapSeconds: 0,
                talkMinutesCap: 0,
                talkPeriod: 'weekly'
            };
        }
        const spendDay = u.spendDay || u.day || null;
        const todayActive = spendDay === day;
        let talkCapSeconds = 0;
        let talkMinutesCap = 0;
        let talkPeriod = 'weekly';
        let talkSecondsUsed = Number(u.talkSecondsUsed) || 0;
        try {
            if (ownerKey) {
                const effective = getEffectivePlan(ownerKey);
                rollTalkPeriod(u, effective.plan, effective.startsAt || null);
                talkSecondsUsed = Number(u.talkSecondsUsed) || 0;
                talkMinutesCap = Number(effective.def.talkMinutes) || 0;
                talkCapSeconds = Math.max(0, talkMinutesCap) * 60;
                talkPeriod = effective.def.talkPeriod || (effective.plan === 'free' ? 'weekly' : 'period');
            }
        } catch (_) {}
        return {
            ...imagineAdminUsage,
            todayTokens: todayActive ? (Number(u.todayTokens) || 0) : 0,
            todaySpendUsd: todayActive ? roundUsd(Number(u.todaySpendUsd) || 0) : 0,
            todayProviderReportedSpendUsd: todayActive ? roundUsd(Number(u.todayProviderReportedSpendUsd) || 0) : 0,
            todayTokenRatedSpendUsd: todayActive ? roundUsd(Number(u.todayTokenRatedSpendUsd) || 0) : 0,
            todayEstimatedSpendUsd: todayActive ? roundUsd(Number(u.todayEstimatedSpendUsd) || 0) : 0,
            todayGrokSpendUsd: todayActive ? roundUsd(Number(u.todayGrokSpendUsd) || 0) : 0,
            todayOpenaiSpendUsd: todayActive ? roundUsd(Number(u.todayOpenaiSpendUsd) || 0) : 0,
            todayDeepseekSpendUsd: todayActive ? roundUsd(Number(u.todayDeepseekSpendUsd) || 0) : 0,
            totalTokens: Number(u.totalTokens) || 0,
            totalSpendUsd: roundUsd(
                u.totalSpendUsd != null
                    ? Number(u.totalSpendUsd) || 0
                    : (Number(u.fastSpendUsd) || 0) + thinkShareUsed(u) + expert16Used(u)
            ),
            totalProviderReportedSpendUsd: roundUsd(Number(u.totalProviderReportedSpendUsd) || 0),
            totalTokenRatedSpendUsd: roundUsd(Number(u.totalTokenRatedSpendUsd) || 0),
            totalEstimatedSpendUsd: roundUsd(Number(u.totalEstimatedSpendUsd) || 0),
            totalGrokSpendUsd: roundUsd(Number(u.totalGrokSpendUsd) || 0),
            totalOpenaiSpendUsd: roundUsd(Number(u.totalOpenaiSpendUsd) || 0),
            totalDeepseekSpendUsd: roundUsd(Number(u.totalDeepseekSpendUsd) || 0),
            periodFastSpendUsd: roundUsd(Number(u.fastSpendUsd) || 0),
            periodThinkShareSpendUsd: thinkShareUsed(u),
            periodExpert16SpendUsd: expert16Used(u),
            periodOtherSpendUsd: roundUsd(thinkShareUsed(u) + expert16Used(u)),
            todayTalkSeconds: todayActive ? (Number(u.todayTalkSeconds) || 0) : 0,
            talkSecondsUsed,
            talkCapSeconds,
            talkMinutesCap,
            talkPeriod
        };
    }

    function listGuestUsageAdmin({ linkedDevices, query, page, pageSize }) {
        const store = read();
        const day = utcDayKey();
        const accountDevices = new Set(linkedDevices);
        for (const payment of store.payments) {
            if (payment.userId && payment.deviceId) accountDevices.add(payment.deviceId);
        }

        const devices = [];
        for (const [deviceId, usage] of Object.entries(store.usage)) {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deviceId) || deviceId.startsWith('u_')) continue;
            if (accountDevices.has(deviceId) || store.subscriptions[deviceId]?.migratedTo) continue;
            if (!deviceId.toLowerCase().includes(query) || !usage || typeof usage !== 'object') continue;

            const totals = migrateUsageTotals({ ...usage }, day);
            const today = totals.spendDay === day;
            const imagesToday = usage.imageDay === day ? Number(usage.imagesToday) || 0 : 0;
            const talkSecondsToday = today ? Number(totals.todayTalkSeconds) || 0 : 0;
            const lastChatTime = Date.parse(usage.lastSpend?.at);
            if (!totals.totalTokens && !totals.totalSpendUsd && !imagesToday && !talkSecondsToday &&
                !usage.talkSecondsUsed && !Number.isFinite(lastChatTime)) continue;

            devices.push({
                deviceId,
                todayTokens: today ? Number(totals.todayTokens) || 0 : 0,
                totalTokens: Number(totals.totalTokens) || 0,
                todayCostUsd: today ? Number(totals.todaySpendUsd) || 0 : 0,
                totalCostUsd: Number(totals.totalSpendUsd) || 0,
                imagesToday,
                talkSecondsToday,
                lastChatAt: Number.isFinite(lastChatTime) ? new Date(lastChatTime).toISOString() : null
            });
        }
        devices.sort((a, b) =>
            (b.lastChatAt || '').localeCompare(a.lastChatAt || '') || a.deviceId.localeCompare(b.deviceId)
        );
        const total = devices.length;
        const currentPage = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
        const start = (currentPage - 1) * pageSize;
        return { devices: devices.slice(start, start + pageSize), total, page: currentPage, pageSize, day };
    }

    function recordGuestMessage() {
        read().guestMessagesSent += 1;
        save();
    }

    function getGuestMessagesSent() {
        return read().guestMessagesSent;
    }

    function recordSiteVisitor(visitorKey, now = Date.now()) {
        const key = String(visitorKey || '').toLowerCase();
        const timestamp = Number(now);
        if (!/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(timestamp)) return false;
        const store = read();
        if (!store.siteVisitors || typeof store.siteVisitors !== 'object' || Array.isArray(store.siteVisitors)) {
            store.siteVisitors = {};
        }
        const current = store.siteVisitors[key];
        const at = new Date(timestamp).toISOString();
        if (!current || typeof current !== 'object') {
            store.siteVisitors[key] = { firstSeenAt: at, lastSeenAt: at };
            save();
            return true;
        }
        const lastSeen = Date.parse(current.lastSeenAt || current.firstSeenAt || '');
        // Throttle repeat page loads to avoid unnecessary persistence writes.
        if (Number.isFinite(lastSeen) && timestamp - lastSeen < 5 * 60 * 1000) return false;
        if (!Date.parse(current.firstSeenAt || '')) current.firstSeenAt = at;
        current.lastSeenAt = at;
        save();
        return true;
    }

    function getSiteVisitorStats(now = Date.now()) {
        const timestamp = Number(now);
        const visitors = Object.values(read().siteVisitors || {}).filter(visitor =>
            visitor && typeof visitor === 'object' && Number.isFinite(Date.parse(visitor.lastSeenAt || ''))
        );
        const countSince = duration => visitors.reduce((total, visitor) =>
            total + (Date.parse(visitor.lastSeenAt) >= timestamp - duration ? 1 : 0), 0
        );
        return {
            last2Hours: countSince(2 * 60 * 60 * 1000),
            last24Hours: countSince(24 * 60 * 60 * 1000),
            last3Months: countSince(90 * 24 * 60 * 60 * 1000),
            allTime: visitors.length,
            asOf: new Date(timestamp).toISOString()
        };
    }

    function ensureUsage(deviceId) {
        const store = read();
        const day = utcDayKey();
        const effective = getEffectivePlan(deviceId);
        let u = store.usage[deviceId];
        if (!u) {
            u = emptyUsageRow(day, effective.startsAt || null);
            store.usage[deviceId] = u;
            save();
            return u;
        }
        if (!Array.isArray(u.officeDocumentExports)) u.officeDocumentExports = [];
        // Migrate legacy-only rows
        if (u.fastSpendUsd == null) u.fastSpendUsd = 0;
        if (u.thinkingSpendUsd == null) u.thinkingSpendUsd = 0;
        if (u.expert4SpendUsd == null) u.expert4SpendUsd = 0;
        if (u.thinkShareSpendUsd == null) {
            u.thinkShareSpendUsd = roundUsd(Number(u.otherSpendUsd) || 0);
        }
        if (u.expert16SpendUsd == null) u.expert16SpendUsd = 0;
        if (u.customChatExtraSpendUsd == null) u.customChatExtraSpendUsd = 0;
        if (u.chatSpendUsd == null) u.chatSpendUsd = 0;
        if (u.studioSpendUsd == null) u.studioSpendUsd = 0;
        if (u.otherSpendUsd == null) u.otherSpendUsd = roundUsd(thinkShareUsed(u) + expert16Used(u));
        rollDailySpendCounters(u, day);
        rollImageDay(u, day);
        if (u.imagineDay !== day) {
            u.imagineDay = day;
            u.imagineSearchesToday = 0;
            u.imagineImagesToday = 0;
            u.imagineVideosToday = 0;
            save();
        } else {
            if (u.imagineSearchesToday == null) u.imagineSearchesToday = 0;
            if (u.imagineImagesToday == null) u.imagineImagesToday = 0;
            if (u.imagineVideosToday == null) u.imagineVideosToday = 0;
        }
        if (u.talkSecondsUsed == null) u.talkSecondsUsed = 0;
        rollTalkPeriod(u, effective.plan, effective.startsAt || null);

        if (effective.plan === 'free') {
            // Free Fast: small daily $ allowance resets at UTC midnight
            if (u.day !== day) {
                u.day = day;
                u.fastSpendUsd = 0;
                u.fast = 0;
                u.fastHalved = false;
                save();
            }
        } else {
            // Paid: buckets are period budgets (no daily Fast reset)
            if (u.day !== day) {
                u.day = day;
                save();
            }
        }

        const subscriptionStart = Date.parse(effective.startsAt || '');
        const cycleIndex = Number.isFinite(subscriptionStart) ? Math.max(0, Math.floor((Date.now() - subscriptionStart) / PAID_PERIOD_MS)) : 0;
        const periodKey = Number.isFinite(subscriptionStart) ? new Date(subscriptionStart + cycleIndex * PAID_PERIOD_MS).toISOString() : null;
        if ((u.periodStartsAt || null) !== periodKey) {
            u.periodStartsAt = periodKey;
            u.fastSpendUsd = 0;
            u.thinkShareSpendUsd = 0;
            u.thinkingSpendUsd = 0;
            u.expert4SpendUsd = 0;
            u.expert16SpendUsd = 0;
            u.customChatExtraSpendUsd = 0;
            u.chatSpendUsd = 0;
            u.studioSpendUsd = 0;
            u.otherSpendUsd = 0;
            u.thinking = 0;
            u.expert4 = 0;
            u.expert16 = 0;
            // Keep same-day free fast counter if somehow on free; for paid clear Fast spend
            if (effective.plan !== 'free') {
                u.fast = 0;
            }
            // Re-key Talk for the new paid period (or Free week)
            rollTalkPeriod(u, effective.plan, periodKey);
            save();
        }
        return u;
    }

    function resolveUsageKind(mode, agents) {
        const key = mode === 'fast' ? 'normal' : (mode || 'normal');
        if (key === 'smart') return 'thinking';
        if (key === 'expert') {
            const n = Number(agents);
            if (n >= 16) return 'expert16';
            return 'expert4';
        }
        return 'fast';
    }

    function budgetCapsFor(deviceId) {
        const effective = getEffectivePlan(deviceId);
        return {
            plan: effective.plan,
            def: effective.def,
            caps: effective.caps,
            fastCap: roundUsd(effective.def.fastUsd),
            thinkShareCap: roundUsd(effective.def.thinkShareUsd),
            expert16Cap: roundUsd(effective.def.expert16Usd),
            // Back-compat alias (ThinkShare + Expert16)
            otherCap: roundUsd(
                (Number(effective.def.thinkShareUsd) || 0) + (Number(effective.def.expert16Usd) || 0)
            ),
            startsAt: effective.startsAt,
            endsAt: effective.endsAt
        };
    }

    function remainingFor(deviceId, pool) {
        const { fastCap, thinkShareCap, expert16Cap } = budgetCapsFor(deviceId);
        const u = ensureUsage(deviceId);
        if (pool === 'fast') {
            return roundUsd(Math.max(0, fastCap - (Number(u.fastSpendUsd) || 0)));
        }
        if (pool === 'expert16') {
            return roundUsd(Math.max(0, expert16Cap - expert16Used(u)));
        }
        // thinkShare (and legacy "other")
        return roundUsd(Math.max(0, thinkShareCap - thinkShareUsed(u)));
    }

    function remainingCustomModel(deviceId, kind) {
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const cap = kind === 'thinking'
            ? Number(effective.def.thinkingUsd) || 0
            : Number(effective.def.expert4Usd) || 0;
        const used = kind === 'thinking'
            ? Number(u.thinkingSpendUsd) || 0
            : Number(u.expert4SpendUsd) || 0;
        return roundUsd(Math.max(0, cap - used));
    }

    function remainingCustomChatExtra(deviceId) {
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const cap = Number(effective.customPlan?.budgets?.customChatExtraUsd ?? effective.customPlan?.customChatExtraUsd) || 0;
        const used = Number(u.customChatExtraSpendUsd) || 0;
        return roundUsd(Math.max(0, cap - used));
    }

    /**
     * Demote paid subscription to Free when all usable $ buckets are exhausted.
     */
    function demoteToFree(deviceId, reason) {
        if (!deviceId) return null;
        const store = read();
        const sub = store.subscriptions[deviceId];
        if (!sub || !sub.plan || sub.plan === 'free') return null;
        const phone = normalizePhone(sub.phone);
        if (phone && store.phoneIndex[phone] === deviceId) {
            delete store.phoneIndex[phone];
        }
        store.subscriptions[deviceId] = {
            plan: 'free',
            phone: null,
            startsAt: null,
            endsAt: null,
            paymentRequestId: null,
            caps: null,
            stackMode: null,
            queuedSubscriptions: Array.isArray(sub.queuedSubscriptions) ? sub.queuedSubscriptions.slice() : [],
            demotedAt: new Date().toISOString(),
            demoteReason: String(reason || 'budget_exhausted').slice(0, 200)
        };
        // Start fresh Free daily allowance
        const u = store.usage[deviceId] || emptyUsageRow(utcDayKey(), null);
        u.periodStartsAt = null;
        u.fastSpendUsd = 0;
        u.thinkShareSpendUsd = 0;
        u.expert16SpendUsd = 0;
        u.otherSpendUsd = 0;
        u.day = utcDayKey();
        u.fast = 0;
        u.thinking = 0;
        u.expert4 = 0;
        u.expert16 = 0;
        rollTalkPeriod(u, 'free', null);
        store.usage[deviceId] = u;
        save();
        flushSync();
        return store.subscriptions[deviceId];
    }

    function maybeDemoteIfExhausted(deviceId) {
        const effective = getEffectivePlan(deviceId);
        if (effective.plan === 'free') return { demoted: false, plan: 'free' };
        const u = ensureUsage(deviceId);
        const fastCap = roundUsd(effective.def.fastUsd);
        const thinkShareCap = roundUsd(effective.def.thinkShareUsd);
        const expert16Cap = roundUsd(effective.def.expert16Usd);
        const fastDone = (Number(u.fastSpendUsd) || 0) >= fastCap - 1e-9;
        const thinkDone = thinkShareCap <= 0
            ? true
            : (thinkShareUsed(u) >= thinkShareCap - 1e-9);
        const e16Done = expert16Cap <= 0
            ? true
            : (expert16Used(u) >= expert16Cap - 1e-9);
        // Demote when every usable paid bucket is exhausted (no borrowing across buckets).
        const customExtraDone = effective.plan !== 'custom' || remainingCustomChatExtra(deviceId) <= 1e-9;
        const allotmentDone = fastDone && thinkDone && e16Done && customExtraDone;
        if (allotmentDone) {
            demoteToFree(deviceId, 'paid_allotment_exhausted');
            return { demoted: true, plan: 'free' };
        }
        return { demoted: false, plan: effective.plan };
    }

    function buildLimitError(kind, deviceId) {
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const upgradeUrl = '/upgrade';
        const pool = poolForKind(kind) || 'fast';
        const fastCap = roundUsd(effective.def.fastUsd);
        const thinkShareCap = roundUsd(effective.def.thinkShareUsd);
        const expert16Cap = roundUsd(effective.def.expert16Usd);
        const fastUsed = roundUsd(u.fastSpendUsd || 0);
        const thinkUsed = thinkShareUsed(u);
        const e16Used = expert16Used(u);
        const modes = modesForPlan(effective.plan);

        function pctUsed(used, cap) {
            const lim = Number(cap) || 0;
            if (lim <= 0) return 100;
            return Math.max(0, Math.min(100, Math.round((Number(used) || 0) / lim * 100)));
        }

        const labels = {
            thinking: 'Thinking',
            expert4: 'Expert 4 (4-AI)',
            expert16: 'Expert 16 (16-AI)',
            thinkShare: 'Thinking / Expert 4',
            other: 'Thinking / Expert',
            fast: 'Fast'
        };

        // Mode not on this plan (hard gate — not a spend issue)
        if (kind === 'thinking' && !modes.thinking) {
            return {
                status: 429,
                code: 'plan_required',
                reply: 'Thinking is not included on Free. Plan used — please upgrade.',
                upgradeUrl,
                limit: { kind, pool: 'thinkShare', percent: 100, percentLeft: 0, unit: 'percent', plan: effective.plan }
            };
        }
        if (kind === 'expert4' && !modes.expert4) {
            return {
                status: 429,
                code: 'plan_required',
                reply: 'Expert 4 is not included on ' + (effective.def.label || effective.plan) +
                    '. Plan used — please upgrade.',
                upgradeUrl,
                limit: { kind, pool: 'thinkShare', percent: 100, percentLeft: 0, unit: 'percent', plan: effective.plan }
            };
        }
        if (kind === 'expert16' && !modes.expert16) {
            return {
                status: 429,
                code: 'plan_required',
                reply: 'Expert 16 is not included on ' + (effective.def.label || effective.plan) +
                    '. Plan used — please upgrade.',
                upgradeUrl,
                limit: { kind, pool: 'expert16', percent: 100, percentLeft: 0, unit: 'percent', plan: effective.plan }
            };
        }

        if (pool === 'fast') {
            const percent = pctUsed(fastUsed, fastCap);
            return {
                status: 429,
                code: 'limit_reached',
                reply: 'Plan used — please upgrade. Fast allowance is ' + percent + '% used.',
                upgradeUrl,
                limit: {
                    kind: 'fast',
                    pool: 'fast',
                    percent,
                    percentLeft: Math.max(0, 100 - percent),
                    unit: 'percent',
                    plan: effective.plan,
                    resets: effective.plan === 'free' ? 'utc_midnight' : 'period'
                }
            };
        }

        if (pool === 'expert16') {
            const percent = pctUsed(e16Used, expert16Cap);
            return {
                status: 429,
                code: 'limit_reached',
                reply: 'Plan used — please upgrade. Expert 16 allowance is ' + percent + '% used.',
                upgradeUrl,
                limit: {
                    kind,
                    pool: 'expert16',
                    percent,
                    percentLeft: Math.max(0, 100 - percent),
                    unit: 'percent',
                    plan: effective.plan,
                    resets: 'period'
                }
            };
        }

        // thinkShare
        const percent = pctUsed(thinkUsed, thinkShareCap);
        const shareLabel = modes.expert4
            ? 'Thinking & Expert 4 share this allowance'
            : 'Thinking allowance';
        return {
            status: 429,
            code: 'limit_reached',
            reply: 'Plan used — please upgrade. ' + (labels[kind] || 'This mode') +
                ' allowance is ' + percent + '% used. ' + shareLabel + '.',
            upgradeUrl,
            limit: {
                kind,
                pool: 'thinkShare',
                percent,
                percentLeft: Math.max(0, 100 - percent),
                unit: 'percent',
                plan: effective.plan,
                resets: 'period'
            }
        };
    }

    /**
     * Check whether a chat request is allowed. Does not consume budget.
     * Demotes to Free when paid allotment is already fully used.
     */
    function buildImageLimitError(deviceId) {
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const cap = Number(effective.def.imagesPerDay) || 0;
        const used = Number(u.imagesToday) || 0;
        const percent = cap <= 0 ? 100 : Math.max(0, Math.min(100, Math.round(used / cap * 100)));
        return {
            status: 429,
            code: 'image_limit_reached',
            reply: 'Daily image limit reached (' + percent + '% used). Resets at UTC midnight. Documents/files are still unlimited.',
            upgradeUrl: '/upgrade',
            limit: {
                kind: 'images',
                pool: 'images',
                percent,
                percentLeft: Math.max(0, 100 - percent),
                unit: 'percent',
                plan: effective.plan,
                resets: 'utc_midnight'
            }
        };
    }

    function imagineAllowance(deviceId, type, user) {
        const effective = getEffectivePlan(deviceId);
        const usage = user || ensureUsage(deviceId);
        const mediaType = type === 'video' ? 'video' : 'image';
        const paid = PLAN_DEFS[effective.plan];
        const day = utcDayKey();
        const period = effective.startsAt || null;
        const current = usage.imaginePaid?.period === period ? usage.imaginePaid : null;
        const mediaField = mediaType === 'video' ? 'imagineVideosToday' : 'imagineImagesToday';
        const cap = (def, field) => Number(def?.[field]) || 0;
        const mediaCapField = mediaType === 'video' ? 'imagineVideosPerDay' : 'imagineImagesPerDay';
        const usePaid = !!period && (current?.imagineSearchesToday || 0) < cap(paid, 'imagineSearchesPerDay')
            && (current?.[mediaField] || 0) < cap(paid, mediaCapField);
        const counters = usePaid ? current : usage.imagineDay === day ? usage : null;
        const def = usePaid ? paid : PLAN_DEFS.free;
        return {
            paid: usePaid, period, mediaType, mediaField,
            searchCap: cap(def, 'imagineSearchesPerDay'), searchesUsed: Number(counters?.imagineSearchesToday) || 0,
            mediaCap: cap(def, mediaCapField), mediaUsed: Number(counters?.[mediaField]) || 0,
            imagesCap: cap(def, 'imagineImagesPerDay'), imagesUsed: Number(counters?.imagineImagesToday) || 0,
            videosCap: cap(def, 'imagineVideosPerDay'), videosUsed: Number(counters?.imagineVideosToday) || 0
        };
    }

    function checkImagineAllowed(deviceId, type, isNewSearch) {
        if (!deviceId) return { ok:false, error:{ status:400, code:'missing_client', reply:'Refresh the page and try again.' } };
        const allowance = imagineAllowance(deviceId, type);
        const searchedOut = isNewSearch !== false && allowance.searchesUsed >= allowance.searchCap;
        if (searchedOut || allowance.mediaUsed >= allowance.mediaCap) return {
            ok:false, error:{ status:429, code:searchedOut ? 'imagine_search_limit' : 'imagine_media_limit',
                reply:'Your Free Imagine allowance is used up. It refreshes at midnight UTC.', upgradeUrl:'/upgrade' }
        };
        return { ok:true, ...allowance };
    }

    function recordImagine(deviceId, type, count, isNewSearch, allowance) {
        if (!deviceId) return null;
        const u = ensureUsage(deviceId);
        const current = allowance || imagineAllowance(deviceId, type, u);
        let bucket = u;
        if (current.paid) {
            if (u.imaginePaid?.period !== current.period) u.imaginePaid = { period:current.period };
            bucket = u.imaginePaid;
        }
        if (isNewSearch !== false) bucket.imagineSearchesToday = (Number(bucket.imagineSearchesToday) || 0) + 1;
        bucket[current.mediaField] = (Number(bucket[current.mediaField]) || 0) + Math.max(0, Number(count) || 0);
        flushSync();
        return { searchesUsed:bucket.imagineSearchesToday || 0, imagesUsed:bucket.imagineImagesToday || 0, videosUsed:bucket.imagineVideosToday || 0 };
    }

    function getOfficeDocumentAllowance(deviceId) {
        const effective = getEffectivePlan(deviceId || '');
        const u = deviceId ? ensureUsage(deviceId) : {};
        const now = Date.now();
        const recent = (u.officeDocumentExports || []).filter(time => {
            const ms = typeof time === 'number' ? time : Date.parse(time);
            return ms > now - OFFICE_DOCUMENT_WINDOW_MS && ms <= now;
        });
        const period = effective.startsAt;
        const paidLimit = OFFICE_DOCUMENT_CAPS[effective.plan];
        const paidUsed = u.paidOfficeExports?.period === period ? Number(u.paidOfficeExports.used) || 0 : 0;
        const paid = !!period && Number.isFinite(paidLimit) && (paidLimit === 0 || paidUsed < paidLimit);
        const limit = paid ? paidLimit : OFFICE_DOCUMENT_CAPS.free;
        const used = paid ? paidUsed : recent.length;
        const unlimited = limit === 0;
        return { ok:unlimited || used < limit, used, limit, paid, period,
            unlimited, remaining:unlimited ? null : Math.max(0, limit - used),
            resetsAt:paid ? effective.endsAt : recent.length ? new Date((typeof recent[0] === 'number' ? recent[0] : Date.parse(recent[0])) + OFFICE_DOCUMENT_WINDOW_MS).toISOString() : null };
    }

    function recordOfficeDocumentExport(deviceId) {
        const current = getOfficeDocumentAllowance(deviceId);
        if (!deviceId || !current.ok) return current;
        const u = ensureUsage(deviceId);
        if (current.paid) {
            u.paidOfficeExports = { period:current.period, used:current.used + 1 };
        } else {
            const cutoff = Date.now() - OFFICE_DOCUMENT_WINDOW_MS;
            u.officeDocumentExports = (u.officeDocumentExports || []).filter(time =>
                (typeof time === 'number' ? time : Date.parse(time)) > cutoff);
            u.officeDocumentExports.push(Date.now());
        }
        flushSync();
        return getOfficeDocumentAllowance(deviceId);
    }

    function checkImageAllowed(deviceId) {
        if (!deviceId) {
            return {
                ok: false,
                error: {
                    status: 400,
                    code: 'missing_client',
                    reply: 'Missing device id. Refresh and try again.',
                    upgradeUrl: '/upgrade'
                }
            };
        }
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const cap = effective.plan === 'free' ? Number(effective.def.imagesPerDay) || 0 : 0;
        const used = Number(u.imagesToday) || 0;
        if (cap > 0 && used >= cap) {
            return { ok: false, error: buildImageLimitError(deviceId) };
        }
        return { ok: true, left: Math.max(0, cap - used), cap, used };
    }

    /**
     * Count one image send against the daily image cap (UTC day).
     * Does not touch $ buckets — image token cost is recorded via recordSpend into Fast/etc.
     */
    function recordImage(deviceId) {
        if (!deviceId) return null;
        const u = ensureUsage(deviceId);
        rollImageDay(u, utcDayKey());
        u.imagesToday = (Number(u.imagesToday) || 0) + 1;
        flushSync();
        return { imagesToday: u.imagesToday, imagesCap: Number(getEffectivePlan(deviceId).def.imagesPerDay) || 0 };
    }

    function talkCapSeconds(def) {
        const mins = Number(def && def.talkMinutes) || 0;
        return Math.max(0, mins) * 60;
    }

    function buildTalkLimitError(deviceId) {
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const capSec = talkCapSeconds(effective.def);
        const used = Number(u.talkSecondsUsed) || 0;
        const percent = capSec <= 0 ? 100 : Math.max(0, Math.min(100, Math.round(used / capSec * 100)));
        const period = (effective.def.talkPeriod === 'weekly') ? 'weekly' : 'period';
        const resetHint = period === 'weekly'
            ? 'Resets each UTC week.'
            : 'Resets with your paid period.';
        return {
            status: 429,
            code: 'talk_limit_reached',
            reply: 'Talk (Live / speak-aloud) limit reached (' + percent + '% used). ' + resetHint,
            upgradeUrl: '/upgrade',
            limit: {
                kind: 'talk',
                pool: 'talk',
                percent,
                percentLeft: Math.max(0, 100 - percent),
                unit: 'percent',
                plan: effective.plan,
                period,
                resets: period === 'weekly' ? 'utc_week' : 'paid_period'
            }
        };
    }

    /**
     * Check Talk (Live/TTS voice time) allowance. Does not consume.
     * @param {string} deviceId
     * @param {number} [secondsNeeded=0] - estimated seconds for this utterance
     */
    function checkTalkAllowed(deviceId, secondsNeeded) {
        if (!deviceId) {
            return {
                ok: false,
                error: {
                    status: 400,
                    code: 'missing_client',
                    reply: 'Missing device id. Refresh and try again.',
                    upgradeUrl: '/upgrade'
                }
            };
        }
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        const capSec = talkCapSeconds(effective.def);
        const used = Number(u.talkSecondsUsed) || 0;
        const need = Math.max(0, Number(secondsNeeded) || 0);
        if (capSec <= 0) {
            return { ok: false, error: buildTalkLimitError(deviceId), leftSec: 0, capSec: 0, used };
        }
        if (used >= capSec - 1e-9) {
            return { ok: false, error: buildTalkLimitError(deviceId), leftSec: 0, capSec, used };
        }
        // Hard-stop: do not start an utterance that would fully exhaust leftover under need
        // Still allow if any time remains (last clip may slightly overrun).
        return {
            ok: true,
            leftSec: Math.max(0, capSec - used),
            capSec,
            used,
            need
        };
    }

    /**
     * Record Talk seconds (Live / TTS). Hard-stop pool — never borrows from mode $.
     */
    function recordTalk(deviceId, seconds) {
        if (!deviceId) return null;
        const sec = Math.max(0, Number(seconds) || 0);
        if (sec <= 0) return null;
        const effective = getEffectivePlan(deviceId);
        const u = ensureUsage(deviceId);
        rollTalkPeriod(u, effective.plan, effective.startsAt || null);
        rollDailySpendCounters(u, utcDayKey());
        u.talkSecondsUsed = Math.round(((Number(u.talkSecondsUsed) || 0) + sec) * 100) / 100;
        u.todayTalkSeconds = Math.round(((Number(u.todayTalkSeconds) || 0) + sec) * 100) / 100;
        flushSync();
        const capSec = talkCapSeconds(effective.def);
        return {
            talkSecondsUsed: u.talkSecondsUsed,
            talkCapSeconds: capSec,
            talkMinutes: Number(effective.def.talkMinutes) || 0
        };
    }

    function checkChatAllowed(deviceId, mode, agents, opts) {
        if (!deviceId) {
            return {
                ok: false,
                error: {
                    status: 400,
                    code: 'missing_client',
                    reply: 'Missing device id. Refresh and try again.',
                    upgradeUrl: '/upgrade'
                }
            };
        }
        const options = opts && typeof opts === 'object' ? opts : {};
        const surface = normalizeSurface(options.surface);
        const hasImage = !!options.hasImage;
        const demote = surface === 'chat' && !options.sharedAi ? maybeDemoteIfExhausted(deviceId) : { demoted: false };
        const kind = resolveUsageKind(mode, agents);
        const pool = poolForKind(kind);
        const effective = getEffectivePlan(deviceId);
        const modes = modesForPlan(effective.plan, effective.customPlan);

        if (kind === 'thinking' && !modes.thinking) {
            return { ok: false, error: buildLimitError(kind, deviceId), kind, pool };
        }
        if (kind === 'expert4' && !modes.expert4) {
            return { ok: false, error: buildLimitError(kind, deviceId), kind, pool };
        }
        if (kind === 'expert16' && !modes.expert16) {
            return { ok: false, error: buildLimitError(kind, deviceId), kind, pool };
        }

        if (hasImage) {
            const img = checkImageAllowed(deviceId);
            if (!img.ok) {
                return { ok: false, error: img.error, kind, pool, imageBlocked: true };
            }
        }

        if (options.sharedAi) {
            const credits=getServiceCredits(deviceId,'studioUsd');
            if(!options.noCharge && credits<=0) return {ok:false,error:{status:402,code:'ai_credits_exhausted',reply:'You’re out of AI credits.',upgradeUrl:'/upgrade'},kind,pool,surface};
            return {ok:true,kind,pool,plan:effective.plan,leftUsd:credits/100,hasImage,surface};
        }
        if (surface === 'studio') {
            const credits = getServiceCredits(deviceId, 'studioUsd');
            if (credits < 1) {
                return { ok: false, error: { status: 402, code: 'studio_credits_exhausted', reply: 'You’re out of Studio AI credits. Add Studio credits to continue.', upgradeUrl: '/upgrade' }, kind, pool, surface };
            }
            return { ok: true, kind, pool, plan: effective.plan, leftUsd: credits / 100, hasImage, surface };
        }

        const surfaceLeft = surfaceCap(effective.def, surface) == null ? null : roundUsd(Math.max(0, surfaceCap(effective.def, surface) - surfaceSpend(ensureUsage(deviceId), surface)));
        if (surfaceLeft != null && surfaceLeft <= 1e-9) {
            return { ok: false, error: { status: 429, code: 'surface_limit_reached', reply: 'Your Chat allowance is used for this period. You can still use Studio with Studio AI credits.', upgradeUrl: '/upgrade', limit: { surface, percent: 100, percentLeft: 0, unit: 'percent', plan: effective.plan, resets: 'period' } }, kind, pool, surface };
        }
        const baseLeft = effective.plan === 'custom' && (kind === 'thinking' || kind === 'expert4')
            ? remainingCustomModel(deviceId, kind)
            : remainingFor(deviceId, pool);
        const left = effective.plan === 'custom'
            ? roundUsd(baseLeft + remainingCustomChatExtra(deviceId))
            : baseLeft;
        if (left <= 1e-9) {
            // Hard-stop this bucket; demote only when all usable buckets are done
            if (effective.plan !== 'free') {
                maybeDemoteIfExhausted(deviceId);
            }
            return { ok: false, error: buildLimitError(kind, deviceId), kind, pool, demoted: demote.demoted };
        }
        return { ok: true, kind, pool, plan: effective.plan, leftUsd: surfaceLeft == null ? left : Math.min(left, surfaceLeft), hasImage, surface };
    }

    /**
     * Record actual $ spend after a successful model call.
     * @param {string} deviceId
     * @param {string} kind - fast | thinking | expert4 | expert16
     * @param {{ costUsd: number, model?: string, provider?: string, promptTokens?: number, completionTokens?: number }} spend
     */
    function recordSpend(deviceId, kind, spend) {
        if (!deviceId || !kind) return null;
        const pool = poolForKind(kind);
        if (!pool) return null;
        const cost = roundUsd(spend && spend.costUsd);
        if (cost <= 0) return ensureUsage(deviceId);
        const u = ensureUsage(deviceId);
        const surface = normalizeSurface(spend && spend.surface);
        const effectiveBeforeSpend = getEffectivePlan(deviceId);
        const customBaseLeft = effectiveBeforeSpend.plan === 'custom'
            ? (kind === 'thinking' || kind === 'expert4'
                ? remainingCustomModel(deviceId, kind)
                : remainingFor(deviceId, pool))
            : 0;
        const promptTokens = spend && spend.promptTokens != null ? Math.max(0, Number(spend.promptTokens) || 0) : 0;
        const completionTokens = spend && spend.completionTokens != null ? Math.max(0, Number(spend.completionTokens) || 0) : 0;
        const tokens = promptTokens + completionTokens;
        rollDailySpendCounters(u, utcDayKey());
        if (surface === 'chat') {
            if (pool === 'fast') {
                u.fastSpendUsd = roundUsd((Number(u.fastSpendUsd) || 0) + cost);
                u.fast = (Number(u.fast) || 0) + 1;
            } else if (pool === 'expert16') {
                u.expert16SpendUsd = roundUsd(expert16Used(u) + cost);
                u.expert16 = (Number(u.expert16) || 0) + 1;
            } else {
                // thinkShare — Thinking and Expert 4 share; never borrow from Expert16/Fast
                u.thinkShareSpendUsd = roundUsd(thinkShareUsed(u) + cost);
                if (kind === 'thinking') {
                    u.thinkingSpendUsd = roundUsd((Number(u.thinkingSpendUsd) || 0) + cost);
                    u.thinking = (Number(u.thinking) || 0) + 1;
                } else if (kind === 'expert4') {
                    u.expert4SpendUsd = roundUsd((Number(u.expert4SpendUsd) || 0) + cost);
                    u.expert4 = (Number(u.expert4) || 0) + 1;
                }
            }
            if (effectiveBeforeSpend.plan === 'custom') {
                const sharedPortion = Math.max(0, cost - customBaseLeft);
                if (sharedPortion > 0) {
                    u.customChatExtraSpendUsd = roundUsd((Number(u.customChatExtraSpendUsd) || 0) + sharedPortion);
                }
            }
        }
        u[surface + 'SpendUsd'] = roundUsd((Number(u[surface + 'SpendUsd']) || 0) + cost);
        u.otherSpendUsd = roundUsd(thinkShareUsed(u) + expert16Used(u));
        u.todaySpendUsd = roundUsd((Number(u.todaySpendUsd) || 0) + cost);
        u.totalSpendUsd = roundUsd((Number(u.totalSpendUsd) || 0) + cost);
        const costSource = String((spend && spend.costSource) || 'token_rate');
        const sourceBucket = costSource === 'provider_reported' ? 'ProviderReported'
            : (costSource === 'estimated_text' ? 'Estimated' : 'TokenRated');
        const todaySourceKey = 'today' + sourceBucket + 'SpendUsd';
        const totalSourceKey = 'total' + sourceBucket + 'SpendUsd';
        u[todaySourceKey] = roundUsd((Number(u[todaySourceKey]) || 0) + cost);
        u[totalSourceKey] = roundUsd((Number(u[totalSourceKey]) || 0) + cost);
        u.todayTokens = (Number(u.todayTokens) || 0) + tokens;
        u.totalTokens = (Number(u.totalTokens) || 0) + tokens;
        const provider = normalizeProvider(
            spend && spend.provider,
            spend && spend.model
        );
        if (provider === 'grok') {
            u.todayGrokSpendUsd = roundUsd((Number(u.todayGrokSpendUsd) || 0) + cost);
            u.totalGrokSpendUsd = roundUsd((Number(u.totalGrokSpendUsd) || 0) + cost);
        } else if (provider === 'openai') {
            u.todayOpenaiSpendUsd = roundUsd((Number(u.todayOpenaiSpendUsd) || 0) + cost);
            u.totalOpenaiSpendUsd = roundUsd((Number(u.totalOpenaiSpendUsd) || 0) + cost);
        } else if (provider === 'deepseek') {
            u.todayDeepseekSpendUsd = roundUsd((Number(u.todayDeepseekSpendUsd) || 0) + cost);
            u.totalDeepseekSpendUsd = roundUsd((Number(u.totalDeepseekSpendUsd) || 0) + cost);
        }
        u.lastSpend = {
            at: new Date().toISOString(),
            kind,
            pool,
            costUsd: cost,
            costSource,
            model: spend && spend.model ? String(spend.model) : null,
            provider: provider !== 'unknown' ? provider : null,
            promptTokens: spend && spend.promptTokens != null ? Number(spend.promptTokens) : null,
            completionTokens: spend && spend.completionTokens != null ? Number(spend.completionTokens) : null
        };
        flushSync();
        const demote = surface === 'chat' && !spend.sharedAi ? maybeDemoteIfExhausted(deviceId) : { demoted: false, plan: effectiveBeforeSpend.plan };
        return { usage: u, demoted: demote.demoted, plan: demote.plan };
    }

    /** @deprecated message-count hold — kept as no-op shim for older callers */
    function recordUsage(deviceId, kind) {
        // Soft provisional hold removed; spend is recorded after provider usage arrives.
        return ensureUsage(deviceId);
    }

    function releaseUsage() {
        // No-op: provisional message holds removed under $ budgets.
    }

    function markFastHalved() {
        // No-op: Grok fallback cost is billed via actual tokens into the Fast pool.
    }

    function getStatus(deviceId) {
        const effective = getEffectivePlan(deviceId || '');
        const u = deviceId ? ensureUsage(deviceId) : emptyUsageRow(utcDayKey(), null);
        const day = utcDayKey();
        rollImageDay(u, day);
        const fastCap = roundUsd(effective.def.fastUsd);
        const thinkShareCap = roundUsd(effective.def.thinkShareUsd);
        const expert16Cap = roundUsd(effective.def.expert16Usd);
        const imagesCap = effective.plan === 'free' ? Number(effective.def.imagesPerDay) || 0 : 0;
        rollTalkPeriod(u, effective.plan, effective.startsAt || null);
        const talkCapSec = Math.max(0, (Number(effective.def.talkMinutes) || 0) * 60);
        const talkUsed = Number(u.talkSecondsUsed) || 0;
        const fastUsed = roundUsd(u.fastSpendUsd || 0);
        const thinkUsed = thinkShareUsed(u);
        const e16Used = expert16Used(u);
        const imagesUsed = Number(u.imagesToday) || 0;
        const otherUsed = roundUsd(thinkUsed + e16Used);
        const otherCap = roundUsd(thinkShareCap + expert16Cap);
        const imagineDef = PLAN_DEFS[effective.plan] || PLAN_DEFS.free;
        const officeDocuments = deviceId ? getOfficeDocumentAllowance(deviceId) : { used: 0, limit: Number(OFFICE_DOCUMENT_CAPS[effective.plan]) || 2, unlimited: effective.plan === 'max' };
        const baseDef = getPlanDef(effective.plan);
        const stacked = effective.plan !== 'free' && (
            roundUsd(effective.caps.fastUsd) !== roundUsd(baseDef.fastUsd) ||
            roundUsd(effective.caps.thinkShareUsd) !== roundUsd(baseDef.thinkShareUsd) ||
            roundUsd(effective.caps.expert16Usd) !== roundUsd(baseDef.expert16Usd)
        );
        const modes = modesForPlan(effective.plan, effective.customPlan);
        return {
            plan: effective.plan,
            label: effective.def.label,
            priceUsd: effective.def.priceUsd,
            phone: effective.phone,
            startsAt: effective.startsAt,
            endsAt: effective.endsAt,
            customPlan: effective.customPlan || null,
            customChatExtraSpendUsd: Number(u.customChatExtraSpendUsd) || 0,
            customChatExtraCapUsd: Number(effective.customPlan?.budgets?.customChatExtraUsd ?? effective.customPlan?.customChatExtraUsd) || 0,
            customChatExtraLeftUsd: effective.plan === 'custom' ? remainingCustomChatExtra(deviceId) : 0,
            retainedUsd: effective.def.retainedUsd || 0,
            imagesPerDay: imagesCap,
            imagineSearchesPerDay: Number(imagineDef.imagineSearchesPerDay) || 0,
            imagineImagesPerDay: Number(imagineDef.imagineImagesPerDay) || 0,
            imagineVideosPerDay: Number(imagineDef.imagineVideosPerDay) || 0,
            officeDocumentsPer3Days: officeDocuments.limit,
            officeDocumentsUsed: officeDocuments.used,
            talkMinutes: Number(effective.def.talkMinutes) || 0,
            talkPeriod: effective.def.talkPeriod || (effective.plan === 'free' ? 'weekly' : 'period'),
            modes,
            timezoneNote: effective.plan === 'free'
                ? 'Free Fast allowance and daily image cap reset at UTC midnight. Talk (Live/speak-aloud) resets each UTC week. Thinking/Expert require a paid plan. Document uploads are unlimited.'
                : 'Paid usage and Talk minutes apply to your 30-day plan period. Your plan does not renew automatically.',
            omtDestination: OMT_DESTINATION,
            pricing: {
                note: 'Internal provider rates (not shown to end users).',
                models: Object.keys(MODEL_PRICING).map((id) => {
                    const r = MODEL_PRICING[id];
                    return {
                        id,
                        inputPerMUsd: r.input,
                        outputPerMUsd: r.output,
                        inputLongPerMUsd: r.inputLong || null,
                        outputLongPerMUsd: r.outputLong || null
                    };
                }),
                defaultPerMUsd: DEFAULT_PRICING
            },
            stacking: {
                active: effective.plan !== 'free',
                stacked: !!stacked,
                stackMode: effective.stackMode || null,
                caps: effective.caps || capsFromPlanId(effective.plan),
                baseCaps: capsFromPlanId(effective.plan),
                rules: [
                    'Free → paid: grant full Fast / Thinking / Expert16 allowances for that plan.',
                    'Upgrade to a higher plan: keep current capacity and ADD the difference vs the lower plan (per mode).',
                    'Buy the same plan again: ADD another full allotment per mode (doubles from a single allotment).',
                    'Modes never borrow from each other.'
                ]
            },
            usage: {
                day: u.day,
                unit: 'usd',
                fastSpendUsd: fastUsed,
                fastCapUsd: fastCap,
                fastLeftUsd: roundUsd(Math.max(0, fastCap - fastUsed)),
                thinkShareSpendUsd: thinkUsed,
                thinkShareCapUsd: thinkShareCap,
                thinkShareLeftUsd: roundUsd(Math.max(0, thinkShareCap - thinkUsed)),
                thinkingSpendUsd: Number(u.thinkingSpendUsd) || 0,
                thinkingCapUsd: Number(effective.def.thinkingUsd) || thinkShareCap,
                thinkingLeftUsd: roundUsd(Math.max(0, (Number(effective.def.thinkingUsd) || thinkShareCap) - (Number(u.thinkingSpendUsd) || 0))),
                expert4SpendUsd: Number(u.expert4SpendUsd) || 0,
                expert4BudgetUsd: Number(effective.def.expert4Usd) || 0,
                expert4LeftUsd: roundUsd(Math.max(0, (Number(effective.def.expert4Usd) || 0) - (Number(u.expert4SpendUsd) || 0))),
                expert16SpendUsd: e16Used,
                expert16CapUsd: expert16Cap,
                expert16LeftUsd: roundUsd(Math.max(0, expert16Cap - e16Used)),
                // Back-compat combined "other"
                otherSpendUsd: otherUsed,
                otherCapUsd: otherCap,
                otherLeftUsd: roundUsd(Math.max(0, otherCap - otherUsed)),
                imagesToday: imagesUsed,
                imagesCap,
                imagineSearchesToday: Number(u.imagineSearchesToday) || 0,
                imagineImagesToday: Number(u.imagineImagesToday) || 0,
                imagineVideosToday: Number(u.imagineVideosToday) || 0,
                officeDocumentsUsed: officeDocuments.used,
                officeDocumentsLimit: officeDocuments.limit,
                imagesLeft: Math.max(0, imagesCap - imagesUsed),
                talkSecondsUsed: talkUsed,
                talkCapSeconds: talkCapSec,
                talkLeftSeconds: Math.max(0, talkCapSec - talkUsed),
                talkMinutes: Number(effective.def.talkMinutes) || 0,
                talkPeriod: effective.def.talkPeriod || (effective.plan === 'free' ? 'weekly' : 'period'),
                // Back-compat aliases for older UI that expected message counts:
                fast: fastUsed,
                fastCap: fastCap,
                fastPlanCap: fastCap,
                fastHalved: false,
                thinking: effective.plan === 'custom' ? (Number(u.thinkingSpendUsd) || 0) : thinkUsed,
                thinkingCap: effective.plan === 'custom' ? (Number(effective.def.thinkingUsd) || 0) : thinkShareCap,
                expert4: effective.plan === 'custom' ? (Number(u.expert4SpendUsd) || 0) : 0,
                expert4Cap: effective.plan === 'custom' ? (Number(effective.def.expert4Usd) || 0) : 0,
                expert16: e16Used,
                expert16Cap: expert16Cap,
                requestCounts: {
                    fast: u.fast || 0,
                    thinking: u.thinking || 0,
                    expert4: u.expert4 || 0,
                    expert16: u.expert16 || 0,
                    imagesToday: imagesUsed
                }
            },
            plans: Object.values(PLAN_DEFS).map(p => ({
                id: p.id,
                label: p.label,
                priceUsd: p.priceUsd,
                fastUsd: p.fastUsd,
                thinkShareUsd: p.thinkShareUsd,
                expert16Usd: p.expert16Usd,
                retainedUsd: p.retainedUsd || 0,
                imagesPerDay: p.imagesPerDay || 0,
                imagineSearchesPerDay: p.imagineSearchesPerDay || 0,
                imagineImagesPerDay: p.imagineImagesPerDay || 0,
                imagineVideosPerDay: p.imagineVideosPerDay || 0,
                talkMinutes: p.talkMinutes || 0,
                talkPeriod: p.talkPeriod || (p.id === 'free' ? 'weekly' : 'period'),
                // legacy alias
                otherUsd: roundUsd((p.thinkShareUsd || 0) + (p.expert16Usd || 0)),
                fastPeriod: p.fastPeriod,
                allowThinking: !!p.allowThinking,
                allowExpert4: !!p.allowExpert4,
                allowExpert16: !!p.allowExpert16
            }))
        };
    }

    /**
     * UI-friendly plan status: plan name + percent-used quotas.
     * End users never see dollar amounts or token counts here — budgets stay $ under the hood.
     * Image quota is also percent of the daily image cap.
     * Talk quota is percent of Live/TTS voice-time minutes (week or paid period).
     */
    function getPlanStatusUi(deviceId) {
        const status = getStatus(deviceId);
        const u = status.usage || {};
        const modes = status.modes || modesForPlan(status.plan, status.customPlan);
        const quotas = [];

        function pct(used, limit) {
            const lim = Number(limit) || 0;
            if (lim <= 0) return 0;
            const p = Math.round((Number(used) || 0) / lim * 100);
            return Math.max(0, Math.min(100, p));
        }

        function quotaRow(id, label, period, used, limit, note) {
            const percent = pct(used, limit);
            const leftPct = Math.max(0, 100 - percent);
            const row = {
                id,
                label,
                period,
                unit: 'percent',
                used: percent,
                limit: 100,
                left: leftPct,
                planLimit: 100,
                percent,
                displayUsed: percent + '% used',
                displayLimit: '100%',
                displayLeft: leftPct + '% left'
            };
            if (note) row.note = note;
            return row;
        }

        quotas.push(quotaRow(
            'fast',
            'Fast',
            status.plan === 'free' ? 'daily' : 'monthly',
            u.fastSpendUsd || 0,
            u.fastCapUsd || 0
        ));

        if (status.plan === 'custom') {
            if (modes.thinking) quotas.push(quotaRow('thinking', 'Thinking', '30 days', u.thinkingSpendUsd || 0, u.thinkingCapUsd || 0, 'Included model allowance.'));
            if (modes.expert4) quotas.push(quotaRow('expert4', 'Expert 4', '30 days', u.expert4SpendUsd || 0, u.expert4BudgetUsd || 0, 'Included model allowance.'));
            const extraCap = Number(status.customChatExtraCapUsd) || 0;
            if (extraCap > 0) quotas.push(quotaRow('customChatExtra', 'Shared extra chat usage', '30 days', status.customChatExtraSpendUsd || 0, extraCap, 'Can be used with any AI model included in this plan.'));
        } else if ((u.thinkShareCapUsd || 0) > 0 || modes.thinking) {
            quotas.push(quotaRow(
                'thinkShare',
                modes.expert4 ? 'Thinking + Expert 4' : 'Thinking',
                'monthly',
                u.thinkShareSpendUsd || 0,
                u.thinkShareCapUsd || 0,
                modes.expert4
                    ? 'Thinking and Expert 4 share this allowance — no borrowing from Fast or Expert 16'
                    : 'Thinking only on Plus — Expert 4/16 not included'
            ));
        }

        if ((u.expert16CapUsd || 0) > 0 || modes.expert16) {
            quotas.push(quotaRow(
                'expert16',
                'Expert 16',
                'monthly',
                u.expert16SpendUsd || 0,
                u.expert16CapUsd || 0,
                'Expert 16 has its own allowance — no borrowing from Thinking/Expert 4'
            ));
        }

        if (deviceId) {
            const photo = imagineAllowance(deviceId, 'photo');
            const video = imagineAllowance(deviceId, 'video');
            for (const [id, label, allowance, used, limit] of [
                ['imagineSearches', 'Imagine searches', photo, photo.searchesUsed, photo.searchCap],
                ['imagineImages', 'Imagine images', photo, photo.imagesUsed, photo.imagesCap],
                ['imagineVideos', 'Imagine videos', video, video.videosUsed, video.videosCap]
            ]) {
                const row = quotaRow(id, label, allowance.paid ? 'monthly' : 'daily', used, limit, allowance.paid ? 'Paid period allowance.' : 'Free allowance.');
                row.displayMeta = used + ' of ' + limit + ' used · ' + Math.max(0, limit - used) + ' left';
                quotas.push(row);
            }
        }

        const docs = getOfficeDocumentAllowance(deviceId);
        const documentQuota = quotaRow('officeDocuments', 'Word & PowerPoint', docs.paid ? 'monthly' : '3 days', docs.used, docs.limit, docs.paid ? 'Paid period allowance.' : 'Free rolling allowance.');
        const documentLimit = docs.limit;
        documentQuota.displayMeta = documentLimit === 0
            ? 'Unlimited'
            : (docs.used + ' of ' + documentLimit + ' used · ' + Math.max(0, documentLimit - docs.used) + ' left');
        quotas.push(documentQuota);

        if ((u.imagesCap || 0) > 0) {
            quotas.push(quotaRow(
                'images',
                'Images',
                'daily',
                u.imagesToday || 0,
                u.imagesCap || 0,
                'Daily image count (UTC). Document uploads remain unlimited.'
            ));
        }

        if ((u.talkCapSeconds || 0) > 0 || (status.talkMinutes || 0) > 0) {
            const talkPeriod = (u.talkPeriod === 'weekly' || status.talkPeriod === 'weekly') ? 'weekly' : 'monthly';
            quotas.push(quotaRow(
                'talk',
                'Talk',
                talkPeriod,
                u.talkSecondsUsed || 0,
                u.talkCapSeconds || 0,
                talkPeriod === 'weekly'
                    ? 'Live / speak-aloud voice time this UTC week'
                    : 'Live / speak-aloud voice time this paid period'
            ));
        }

        const shared=String(deviceId||'').startsWith('u_')&&SHARED_AI_CREDITS_ENABLED;
        let displayQuotas=quotas;
        if(shared){
            const {available}=getCredits(deviceId);
            displayQuotas=[
                {id:'aiCredits',label:'AI credits',unit:'credits',left:available.studioAi},
                {id:'mediaCredits',label:'Media credits',unit:'credits',left:available.media},
                ...quotas.filter(quota=>!['fast','thinking','thinkShare','expert4','expert16','customChatExtra'].includes(quota.id))
            ];
        }

        return {
            ok: true,
            plan: status.plan,
            label: status.label,
            priceUsd: status.priceUsd,
            startsAt: status.startsAt,
            endsAt: status.endsAt,
            timezoneNote: shared?'AI models share one credit balance. Media and voice have separate entitlements.':status.timezoneNote,
            modes,
            imagesPerDay: status.imagesPerDay || 0,
            imagineSearchesPerDay: status.imagineSearchesPerDay || 0,
            imagineImagesPerDay: status.imagineImagesPerDay || 0,
            imagineVideosPerDay: status.imagineVideosPerDay || 0,
            talkMinutes: status.talkMinutes || 0,
            talkPeriod: status.talkPeriod || (status.plan === 'free' ? 'weekly' : 'period'),
            quotas: displayQuotas,
            upgradeUrl: '/upgrade'
        };
    }

    /**
     * Public /api/plan payload: plan + stacking hints without exposing $ spend / token counts.
     */
    function getPlanPublic(deviceId) {
        const status = getStatus(deviceId);
        const ui = getPlanStatusUi(deviceId);
        const stacking = status.stacking || {};
        return {
            plan: status.plan,
            label: status.label,
            priceUsd: status.priceUsd,
            phone: status.phone,
            startsAt: status.startsAt,
            endsAt: status.endsAt,
            timezoneNote: status.timezoneNote,
            omtDestination: status.omtDestination,
            stacking: {
                active: !!stacking.active,
                stacked: !!stacking.stacked,
                stackMode: stacking.stackMode || null,
                rules: stacking.rules || []
            },
            quotas: ui.quotas,
            modes: ui.modes || modesForPlan(status.plan, status.customPlan),
            imagesPerDay: ui.imagesPerDay || 0,
            talkMinutes: ui.talkMinutes || 0,
            talkPeriod: ui.talkPeriod || (status.plan === 'free' ? 'weekly' : 'period'),
            plans: (status.plans || []).map((p) => ({
                id: p.id,
                label: p.label,
                priceUsd: p.priceUsd
            })),
            upgradeUrl: '/upgrade'
        };
    }

    function normalizeEmail(value) {
        const norm = String(value || '').trim().toLowerCase();
        if (!norm || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) return null;
        return norm;
    }

    function accountOwnerKey(userId) {
        if (!userId) return null;
        return 'u_' + String(userId);
    }

    function paymentOwnerKey(payment) {
        if (!payment) return null;
        if (payment.userId) return accountOwnerKey(payment.userId);
        return payment.deviceId || null;
    }

    /**
     * Attach device-local payments/subscription to a logged-in account so history
     * and plan status follow the user across devices (not only X-Client-Id).
     */
    function syncAccountPlan(deviceId, userId, email) {
        const uid = userId != null ? String(userId) : '';
        if (!uid) return { ok: false, attached: 0 };
        const ak = accountOwnerKey(uid);
        const emailNorm = normalizeEmail(email);
        const store = read();
        let attached = 0;
        let migratedSub = false;

        for (const p of store.payments) {
            const sameDevice = deviceId && p.deviceId === deviceId;
            const sameEmail = emailNorm && p.email && p.email === emailNorm;
            const alreadyUser = p.userId != null && String(p.userId) === uid;
            if (!alreadyUser && (sameDevice || sameEmail)) {
                p.userId = uid;
                attached += 1;
            }
            if (emailNorm && !p.email && (sameDevice || alreadyUser || String(p.userId) === uid)) {
                p.email = emailNorm;
                attached += 1;
            }
        }

        const deviceSub = deviceId ? store.subscriptions[deviceId] : null;
        const userSub = store.subscriptions[ak];
        const devicePaid = deviceSub && deviceSub.plan && deviceSub.plan !== 'free';
        const userPaid = userSub && userSub.plan && userSub.plan !== 'free';
        if (devicePaid && !userPaid) {
            store.subscriptions[ak] = Object.assign({}, deviceSub);
            const phone = normalizePhone(deviceSub.phone);
            if (phone) store.phoneIndex[phone] = ak;
            store.subscriptions[deviceId] = {
                plan: 'free',
                phone: null,
                startsAt: null,
                endsAt: null,
                paymentRequestId: null,
                caps: null,
                stackMode: null,
                migratedTo: ak,
                migratedAt: new Date().toISOString()
            };
            if (store.usage[deviceId] && !store.usage[ak]) {
                store.usage[ak] = Object.assign({}, store.usage[deviceId]);
            }
            migratedSub = true;
        }

        if (attached || migratedSub) {
            save();
            flushSync();
        }
        return { ok: true, attached, migratedSub, ownerKey: ak };
    }

    function recordFeatureUsage(ownerKey, feature) {
        if (!ownerKey || !['images', 'videos', 'documents', 'code', 'studioGames', 'studioFiles'].includes(feature)) return;
        const u = ensureUsage(ownerKey);
        const day = utcDayKey();
        if (!u.featureUsage || u.featureUsage.day !== day) u.featureUsage = { day, images: 0, videos: 0, documents: 0, code: 0, studioGames: 0, studioFiles: 0 };
        u.featureUsage[feature] = (Number(u.featureUsage[feature]) || 0) + 1;
        if (!u.featureTotals) u.featureTotals = {};
        u.featureTotals[feature] = (Number(u.featureTotals[feature]) || 0) + 1;
        save();
        flushSync();
    }

    function getFeatureUsage(ownerKey) {
        const u = ensureUsage(ownerKey);
        const today = u.featureUsage && u.featureUsage.day === utcDayKey() ? u.featureUsage : {};
        const office = getOfficeDocumentAllowance(ownerKey);
        const def = getEffectivePlan(ownerKey).def;
        return {
            day: utcDayKey(), resetTimezone: 'UTC',
            images: { today: Number(today.images) || 0, total: Number(u.featureTotals && u.featureTotals.images) || 0 },
            videos: { today: Number(today.videos) || 0, total: Number(u.featureTotals && u.featureTotals.videos) || 0 },
            documents: { today: Number(today.documents) || 0, total: Number(u.featureTotals && u.featureTotals.documents) || 0, exportsUsed: office.used, exportLimit: office.limit, unlimitedExports: office.unlimited, resetsAt: office.resetsAt },
            code: { today: Number(today.code) || 0, total: Number(u.featureTotals && u.featureTotals.code) || 0, limit: null },
            studioGames: { today: Number(today.studioGames) || 0, limit: 2, guestOnly: true },
            studioFiles: { today: Number(today.studioFiles) || 0, limit: 2, guestOnly: true },
            pexels: { searches: Number(u.imagineSearchesToday) || 0, searchLimit: Number(def.imagineSearchesPerDay) || Number((PLAN_DEFS[getEffectivePlan(ownerKey).plan] || {}).imagineSearchesPerDay) || 0, images: Number(u.imagineImagesToday) || 0, videos: Number(u.imagineVideosToday) || 0 },
            note: 'Feature activity is tracked separately. AI requests use the shared model allowance.'
        };
    }

    // Consume non-expiring/top-up feature credits (1 credit = $0.01). Monthly/plan
    // balances are represented in the same USD ledger and are always consumed first.
    function pruneCustomCreditLots(c, field) {
        const now = Date.now();
        const list = Array.isArray(c[field]) ? c[field] : [];
        const keep = list.filter(lot => lot && Number(lot.amountUsd) > 0 &&
            (!lot.expiresAt || (Date.parse(lot.expiresAt) > now)));
        c[field] = keep;
        return keep;
    }

    function customLotsCents(lots) {
        return lots.reduce((sum, lot) => sum + Math.max(0, Math.round((Number(lot.amountUsd) || 0) * 100)), 0);
    }

    function carryLegacyAiBalance(ownerKey, wallet, active, cutoff) {
        if (!Number.isFinite(cutoff)) return false;
        let changed=false;
        if (!wallet.aiTopupMigration) {
            const legacyTopup=roundUsd(wallet.chatUsd);
            wallet.studioUsd=roundUsd((Number(wallet.studioUsd)||0)+legacyTopup);
            wallet.chatUsd=0;
            wallet.aiTopupMigration={amountUsd:legacyTopup};
            changed=true;
        }
        const start=Date.parse(active.startsAt||'');
        if(active.plan==='free'||!Number.isFinite(start)||start>=cutoff||active.customPlan?.priceVersion==='credits-v2')return changed;
        const key=active.paymentRequestId||active.startsAt;
        const migrated=wallet.aiAllowanceMigrations||(wallet.aiAllowanceMigrations=[]);
        if(migrated.includes(key))return changed;
        const usage=ensureUsage(ownerKey);
        const pool=remainingFor(ownerKey,'fast')+remainingFor(ownerKey,'thinkShare')+remainingFor(ownerKey,'expert16')+
            (active.plan==='custom'?remainingCustomChatExtra(ownerKey):0);
        const cap=surfaceCap(active.def,'chat');
        const amountUsd=roundUsd(cap==null?pool:Math.min(pool,Math.max(0,cap-surfaceSpend(usage,'chat'))));
        if(amountUsd>0)wallet.studioCustomLots.push({id:'legacy_ai_'+key,amountUsd,expiresAt:active.endsAt||null});
        migrated.push(key);
        return true;
    }

    function ensureStudioWallet(ownerKey) {
        const store=read(), effective=getEffectivePlan(ownerKey);
        // Free AI credits renew every month. Free Media credits are a one-time welcome gift.
        const grants={free:[10,FREE_MEDIA_WELCOME_CREDITS],plus:[200,100],pro:[400,300],max:[700,500],custom:[0,0]};
        const legacyGrants={plus:[50,50],pro:[150,150],max:[250,250]};
        const now=Date.now();
        const started=Date.parse(effective.startsAt||'');
        const period=Number.isFinite(started) ? effective.startsAt+'#'+Math.max(0,Math.floor((now-started)/PAID_PERIOD_MS)) : '';
        const c=store.credits[ownerKey] || {};
        if(!Array.isArray(c.studioCustomLots))c.studioCustomLots=[];
        if(!Array.isArray(c.mediaCustomLots))c.mediaCustomLots=[];
        pruneCustomCreditLots(c, 'studioCustomLots');
        pruneCustomCreditLots(c, 'mediaCustomLots');
        const month = new Date(now).toISOString().slice(0,7);
        const firstMonthlyGrant = c.creditScheduleVersion !== 2;
        let changed = firstMonthlyGrant;
        if (effective.plan === 'free' && (firstMonthlyGrant || c.freeCreditWeek !== month)) {
            c.freeStudioAi = grants.free[0];
            // Accounts that already received free Media credits keep what is left of them.
            if (firstMonthlyGrant && !c.freeMediaGranted) c.freeMedia = grants.free[1];
            c.freeMediaGranted = true;
            c.freeCreditWeek = month;
            changed = true;
        } else if (effective.plan !== 'free' && (firstMonthlyGrant || c.freeCreditWeek !== month)) {
            if (!firstMonthlyGrant) c.freeStudioAi = 0;
            c.freeMediaGranted = true;
            c.freeCreditWeek = month;
            changed = true;
        }
        if (c.studioPeriod !== period || c.studioPlan !== effective.plan || firstMonthlyGrant) {
            const [ai,media]=effective.plan==='free'?[0,0]:grants[effective.plan]||[0,0];
            const sameLegacyPeriod=firstMonthlyGrant&&c.studioPlan===effective.plan&&c.studioPeriod===effective.startsAt&&legacyGrants[effective.plan];
            if (sameLegacyPeriod) {
                const [oldAi,oldMedia]=legacyGrants[effective.plan];
                c.monthlyStudioAi=(Number(c.monthlyStudioAi)||0)+Math.max(0,ai-oldAi);
                c.monthlyMedia=(Number(c.monthlyMedia)||0)+Math.max(0,media-oldMedia);
            } else {
                c.monthlyStudioAi=ai;
                c.monthlyMedia=media;
            }
            c.studioPeriod=period;
            c.studioPlan=effective.plan;
            changed = true;
        }
        c.creditScheduleVersion=2;
        if(SHARED_AI_CREDITS_ENABLED&&String(ownerKey).startsWith('u_')) {
            changed=carryLegacyAiBalance(ownerKey,c,effective,SHARED_AI_CREDITS_CUTOFF)||changed;
        }
        if(changed){store.credits[ownerKey]=c;save();}
        return c;
    }
    function consumeCredits(ownerKey,bucket,costUsd,options = {}){
        const fractional=bucket==='studioUsd'&&options.fractional===true;
        const amount=fractional?roundUsd((Number(costUsd)||0)*100):Math.ceil((Number(costUsd)||0)*100-0.000001);
        if(!ownerKey||amount<=0)return {ok:true,chargedUsd:0,remainingUsd:0};
        const c=ensureStudioWallet(ownerKey),key=bucket==='mediaUsd'?'mediaUsd':bucket==='studioUsd'?'studioUsd':bucket==='documentsUsd'?'documentsUsd':'chatUsd';
        const monthlyKey=key==='mediaUsd'?'monthlyMedia':key==='studioUsd'||key==='documentsUsd'?'monthlyStudioAi':null;
        const customKey=key==='mediaUsd'?'mediaCustomLots':key==='studioUsd'?'studioCustomLots':null;
        const lots=customKey?pruneCustomCreditLots(c,customKey).slice().sort((a,b)=>(Date.parse(a.expiresAt||'9999-12-31')||Infinity)-(Date.parse(b.expiresAt||'9999-12-31')||Infinity)): [];
        const monthly=monthlyKey?Math.max(0,Number(c[monthlyKey])||0):0;
        const custom=customLotsCents(lots);
        const topup=key==='studioUsd'?roundUsd((Number(c[key])||0)*100):Math.max(0,Math.round((Number(c[key])||0)*100));
        const freeKey = monthlyKey === 'monthlyMedia' ? 'freeMedia' : monthlyKey ? 'freeStudioAi' : null;
        const free = freeKey ? Number(c[freeKey]) || 0 : 0;
        const fromMonthly=Math.min(monthly,amount);
        let remainder=amount-fromMonthly;
        const lotDebits=[];
        let grossDebited=fromMonthly;
        for(const lot of lots){
            if(remainder<=0)break;
            const face = key==='studioUsd'?roundUsd(lot.amountUsd*100):Math.round(lot.amountUsd*100);
            const rated = Number.isFinite(lot.service) && lot.service > 0 && lot.funded > 0 && lot.face > 0;
            const flat = options.exactCredits === true;
            const units = Math.min(flat || !rated ? face : lot.service, remainder);
            if(units <= 0)continue;
            const use = flat && rated
                ? units === face ? lot.service : Math.min(lot.service - 1, Math.ceil(units * lot.funded / lot.face))
                : units;
            const ratedDebit = rated
                ? fractional ? roundUsd(use*lot.face/lot.funded) : Math.round(lot.service*lot.face/lot.funded)-Math.round((lot.service-use)*lot.face/lot.funded)
                : use;
            const updatedFace = flat ? face-units :
                rated && use>=lot.service-1e-8 ? 0 : Math.max(0, face-ratedDebit);
            const debit = face - updatedFace;
            lotDebits.push({lot, debit, use, rated});
            remainder -= units;
            grossDebited += debit;
        }
        const fromTopup=Math.min(topup,remainder);
        const fromFree=Math.min(free,remainder-fromTopup);
        const shortfall=roundUsd(remainder-fromTopup-fromFree);
        grossDebited += fromTopup+fromFree;
        const balance=monthly+custom+topup+free;
        if(shortfall>0)return {ok:false,chargedUsd:0,remainingUsd:balance/100,requiredCredits:grossDebited+shortfall,shortfallUsd:shortfall/100};
        if(options.maxCredits!=null&&grossDebited>options.maxCredits)return {ok:false,priceChanged:true,requiredCredits:grossDebited,remainingUsd:balance/100};
        if(options.quoteOnly)return {ok:true,requiredCredits:grossDebited,remainingUsd:balance/100};
        if(monthlyKey)c[monthlyKey]=monthly-fromMonthly;
        const fromCustomLots=lotDebits.map(({lot,debit,use,rated})=>{
            lot.amountUsd=roundUsd(lot.amountUsd-debit/100);
            if(rated)lot.service-=use;
            const part={id:lot.id,amountUsd:roundUsd(debit/100),expiresAt:lot.expiresAt||null};
            if(rated)Object.assign(part,{face:lot.face,funded:lot.funded,service:use});
            return part;
        });
        if(freeKey)c[freeKey]=free-fromFree;
        c[key]=roundUsd((topup-fromTopup)/100);
        read().credits[ownerKey]=c;
        if (!options.deferPersistence) { save(); flushSync(); }
        return {ok:true,chargedUsd:grossDebited/100,requiredCredits:grossDebited,remainingUsd:(balance-grossDebited)/100,fromMonthly,fromTopup,fromCustomLots,fromFree,freeWeek:c.freeCreditWeek};
    }

    // The wallet and publication become durable in the same Postgres commit.
    async function commitStudioPublication(client, ownerKey, credits, isCommitted) {
        const receipt = consumeCredits(ownerKey, 'studioUsd', credits / 100, {
            exactCredits: true, deferPersistence: true
        });
        if (!receipt.ok) {
            throw Object.assign(new Error('Publishing requires 30 Studio AI credits.'), {
                status: 402, code: 'insufficient_credits'
            });
        }
        try {
            await writePgSnapshot(client);
        } catch (error) {
            refundCredits(ownerKey, 'studioUsd', receipt.chargedUsd, receipt);
            throw error;
        }
        try {
            await client.query('COMMIT');
        } catch (error) {
            // A lost connection can hide a successful commit. Check the publication
            // before refunding so a retry cannot reopen a link without its charge.
            if (!(await isCommitted())) {
                refundCredits(ownerKey, 'studioUsd', receipt.chargedUsd, receipt);
                throw error;
            }
        }
        writeFileSync();
    }

    function getServiceCredits(ownerKey,bucket) {
        const {available}=getCredits(ownerKey), media=bucket==='mediaUsd';
        const field=media?'mediaCustomLots':'studioCustomLots';
        const lots=pruneCustomCreditLots(read().credits[ownerKey],field);
        return available[media?'media':'studioAi'] - lots.reduce((sum,lot)=>
            sum+(Number.isFinite(lot.service)?(media?Math.round(lot.amountUsd*100):roundUsd(lot.amountUsd*100))-lot.service:0),0);
    }

    function refundCredits(ownerKey,bucket,amountUsd,receipt){
        const rawAmount=(Number(receipt?.chargedUsd ?? amountUsd)||0)*100;
        const amount=bucket==='studioUsd'?roundUsd(rawAmount):Math.round(rawAmount);if(!ownerKey||amount<=0)return null;
        const c=ensureStudioWallet(ownerKey),key=bucket==='mediaUsd'?'mediaUsd':bucket==='studioUsd'?'studioUsd':bucket==='documentsUsd'?'documentsUsd':'chatUsd';
        const monthlyKey=key==='mediaUsd'?'monthlyMedia':key==='studioUsd'||key==='documentsUsd'?'monthlyStudioAi':null;
        const monthly=receipt&&monthlyKey?Math.min(amount,Number(receipt.fromMonthly)||0):0;
        if(monthlyKey)c[monthlyKey]=(Number(c[monthlyKey])||0)+monthly;
        const customKey=key==='mediaUsd'?'mediaCustomLots':key==='studioUsd'?'studioCustomLots':null;
        const customParts=Array.isArray(receipt&&receipt.fromCustomLots)?receipt.fromCustomLots:[];
        const customCents=customParts.reduce((sum,part)=>sum+roundUsd((Number(part.amountUsd)||0)*100),0);
        if(customKey&&customCents){
            if(!Array.isArray(c[customKey]))c[customKey]=[];
            customParts.forEach(part=>{
                const id=String(part.id||'');
                let lot=c[customKey].find(item=>item.id===id);
                if(!lot){lot={id:id||'refund_'+Date.now().toString(36)+'_'+crypto.randomBytes(2).toString('hex'),amountUsd:0,expiresAt:part.expiresAt||null};c[customKey].push(lot);}
                lot.amountUsd=roundUsd((Number(lot.amountUsd)||0)+(Number(part.amountUsd)||0));
                if(Number.isFinite(part.service)){
                    Object.assign(lot,{face:part.face,funded:part.funded,service:(lot.service||0)+part.service});
                }
            });
        }
        const freeCents = Math.max(0, Number(receipt?.fromFree) || 0);
        const freeKey = monthlyKey === 'monthlyMedia' ? 'freeMedia' : monthlyKey ? 'freeStudioAi' : null;
        if (freeKey && freeCents && (freeKey === 'freeMedia' || receipt.freeWeek === c.freeCreditWeek)) c[freeKey] = (Number(c[freeKey]) || 0) + freeCents;
        const topupCents=Math.max(0,amount-monthly-customCents-freeCents);
        c[key]=roundUsd((Number(c[key])||0)+topupCents/100);read().credits[ownerKey]=c;save();flushSync();return c;
    }
    // Memory uses whole Media credits in the existing wallet. A refundable
    // one-credit hold covers a bounded provider request and its carried balance.
    function memoryLedger(ownerKey) {
        const records = read().memoryMediaLedger;
        return records[ownerKey] ||= { remainder: 0, total: 0, credits: 0, entries: [] };
    }

    async function reserveMemoryCredit(ownerKey, jobId) {
        const ledger = memoryLedger(ownerKey);
        if (ledger.entries.some(entry => entry.id === jobId)) return false;
        if (!ledger.hold) {
            const receipt = consumeCredits(ownerKey, 'mediaUsd', 0.01, { exactCredits: true, deferPersistence: true });
            if (!receipt.ok) return false;
            ledger.hold = { jobId, receipt };
        }
        return ledger.hold.jobId === jobId && await flushAsync();
    }

    async function settleMemoryCredit(ownerKey, jobId, cost, usage) {
        if (!Number.isSafeInteger(cost) || cost < 0 || cost >= 10000000) throw new Error('Invalid memory cost');
        const ledger = memoryLedger(ownerKey);
        if (ledger.hold?.jobId === jobId) {
            const combined = ledger.remainder + cost;
            const credits = Math.floor(combined / 10000000);
            if (!credits) refundCredits(ownerKey, 'mediaUsd', 0.01, ledger.hold.receipt);
            ledger.remainder = combined % 10000000;
            ledger.total += cost;
            ledger.credits += credits;
            ledger.entries.unshift({ id: jobId, at: new Date().toISOString(), cost, credits, usage });
            ledger.entries.length = Math.min(ledger.entries.length, 40);
            delete ledger.hold;
        }
        return await flushAsync();
    }

    function getMemoryUsage(ownerKey) {
        const ledger = read().memoryMediaLedger[ownerKey];
        return {
            totalNanoUsd: ledger?.total || 0, carriedNanoUsd: ledger?.remainder || 0,
            credits: ledger?.credits || 0, entries: ledger?.entries.filter(entry => entry.usage) || []
        };
    }

    /** True while the account still holds Media credits that were bought or granted, not included in a plan. */
    function hasBoughtMediaCredits(ownerKey) {
        const c = ensureStudioWallet(ownerKey);
        return Number(c.mediaUsd) > 0 || pruneCustomCreditLots(c, 'mediaCustomLots').some(lot => lot.amountUsd > 0);
    }

    function getCredits(ownerKey){
        const c=ensureStudioWallet(ownerKey);
        const studioLots=pruneCustomCreditLots(c,'studioCustomLots'),mediaLots=pruneCustomCreditLots(c,'mediaCustomLots');
        read().credits[ownerKey]=c;
        const ai=roundUsd((Number(c.monthlyStudioAi)||0)+(Number(c.freeStudioAi)||0)+studioLots.reduce((sum,lot)=>sum+roundUsd(lot.amountUsd*100),0)+roundUsd((Number(c.studioUsd)||0)*100));
        return {totalUsd:roundUsd(c.totalUsd),rateUsd:0.01, monthly:{studioAi:Number(c.monthlyStudioAi)||0,media:Number(c.monthlyMedia)||0},remaining:{
            chatUsd:roundUsd(c.chatUsd),studioUsd:roundUsd(c.studioUsd),mediaUsd:roundUsd(c.mediaUsd),documentsUsd:roundUsd(c.documentsUsd)
        },available:{
            studioAi:ai,
            media:(Number(c.monthlyMedia)||0)+(Number(c.freeMedia)||0)+customLotsCents(mediaLots)+Math.round((Number(c.mediaUsd)||0)*100)
        },modelCreditSpend:{...c.aiModelCreditSpend},customExpiry:{studio:studioLots.map(l=>l.expiresAt||null),media:mediaLots.map(l=>l.expiresAt||null)}};
    }

    function debitAiModelUsage(ownerKey, kind, costUsd) {
        const cost=roundUsd(costUsd);
        if (!['fast','thinking','expert4','expert16'].includes(kind) || !ownerKey) return {ok:false};
        if (!cost) return {ok:true,chargedUsd:0};
        const charged=consumeCredits(ownerKey,'studioUsd',cost,{fractional:true,deferPersistence:true});
        if (!charged.ok) return charged;
        const wallet=ensureStudioWallet(ownerKey);
        const usage=wallet.aiModelCreditSpend || (wallet.aiModelCreditSpend={});
        usage[kind]=roundUsd((Number(usage[kind])||0)+charged.chargedUsd*100);
        flushSync();
        return charged;
    }

    function recordMessageFeedback({ ownerKey, surface, messageId, rating, excerpt, userMessage, comment, type } = {}) {
        const owner = String(ownerKey || '').slice(0, 160);
        const message = String(messageId || '').slice(0, 220);
        const kind = ['message', 'site-rating', 'site-comment'].includes(String(type || 'message')) ? String(type || 'message') : 'message';
        const vote = kind === 'site-rating' ? Number(rating) : String(rating || '').toLowerCase();
        if (!owner || !message) return { ok: false, error: 'Invalid feedback.' };
        if (kind === 'message' && !['like', 'dislike'].includes(vote)) return { ok: false, error: 'Choose like or dislike.' };
        if (kind === 'site-rating' && (!Number.isInteger(vote) || vote < 1 || vote > 5)) return { ok: false, error: 'Choose a rating from 1 to 5.' };
        const note = String(comment || '').trim().slice(0, 2000);
        if (kind === 'site-comment' && !note) return { ok: false, error: 'Please add a short suggestion.' };
        const store = read();
        if (!Array.isArray(store.feedback)) store.feedback = [];
        const area = String(surface || 'chat').toLowerCase() === 'studio' ? 'studio' : 'chat';
        const existing = store.feedback.find(item => item.ownerKey === owner && item.surface === area && item.messageId === message && (item.type || 'message') === kind);
        const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
        const row = existing || { id: 'fb_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'), ownerKey: owner, surface: area, messageId: message, type: kind, createdAt: new Date().toISOString() };
        row.type = kind;
        row.rating = vote;
        row.excerpt = clean(excerpt).slice(0, 8000);
        row.userMessage = clean(userMessage).slice(0, 4000);
        row.comment = note;
        row.updatedAt = new Date().toISOString();
        if (!existing) store.feedback.unshift(row);
        if (store.feedback.length > 5000) store.feedback.length = 5000;
        save(); flushSync();
        return { ok: true, feedback: { id: row.id, type: row.type, rating: row.rating, surface: row.surface, updatedAt: row.updatedAt } };
    }
    function listFeedbackAdmin(limit) {
        const max = Math.max(1, Math.min(1000, Number(limit) || 500));
        return (read().feedback || []).slice().sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')).slice(0, max).map(item => ({
            id: item.id, type: item.type || 'message', rating: item.rating, surface: item.surface,
            messageId: item.messageId, userMessage: item.userMessage || '', excerpt: item.excerpt || '',
            comment: item.comment || '', ownerKey: item.ownerKey, createdAt: item.createdAt, updatedAt: item.updatedAt
        }));
    }
    function getFeedbackStats(ownerKey) {
        const rows = (read().feedback || []).filter(item => item.ownerKey === ownerKey);
        return {
            likes: rows.filter(item => item.rating === 'like').length,
            dislikes: rows.filter(item => item.rating === 'dislike').length,
            total: rows.length
        };
    }

    function accountRestriction(userId) {
        return userId ? read().accountRestrictions[accountOwnerKey(userId)] || {} : {};
    }

    function updateAccountRestriction(userId, email, action, adminEmail) {
        const store = read();
        const key = accountOwnerKey(userId);
        const entry = { ...accountRestriction(userId), userId, email };
        const now = new Date().toISOString();
        if (action === 'flag' && !entry.flagged) entry.flagged = now;
        else if (action === 'spam' && !entry.spam) entry.spam = now;
        else if (action === 'unflag' && entry.flagged) {
            entry.flagged = null;
            entry.paymentReset = now;
        } else if (action === 'unspam' && entry.spam) entry.spam = null;
        else if (action === 'ban' && entry.flagged && entry.spam && !entry.banned) entry.banned = now;
        else return null;
        if (entry.flagged && entry.spam && !entry.alert) entry.alert = now;
        if (!entry.flagged || !entry.spam) entry.alert = null;
        entry.updatedAt = now;
        entry.updatedBy = adminEmail || 'automatic';
        store.accountRestrictions[key] = entry;
        save();
        return entry;
    }

    function flagExcessivePayments(userId, email) {
        if (!userId) return null;
        const restriction = accountRestriction(userId);
        if (restriction.flagged) return null;
        const dayStart = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
        const cutoff = Math.max(Date.parse(dayStart), Date.parse(restriction.paymentReset || dayStart));
        let requested = 0, completed = 0;
        for (const payment of read().payments) {
            if (String(payment.userId) !== String(userId)) continue;
            if (Date.parse(payment.createdAt) >= cutoff) requested++;
            if (payment.status === 'approved' && Date.parse(payment.decidedAt) >= cutoff) completed++;
        }
        if (requested <= 5 && completed <= 5) return null;
        const entry = updateAccountRestriction(userId, email, 'flag');
        return entry && { ...entry, paymentActivity: { requested, completed, day: dayStart.slice(0, 10) } };
    }

    function listAccountRestrictions() {
        return Object.values(read().accountRestrictions).filter(entry => entry.flagged || entry.spam || entry.banned)
            .sort((a,b) => Number(Boolean(b.alert)) - Number(Boolean(a.alert)) || b.updatedAt.localeCompare(a.updatedAt));
    }

    function createCreditRequest({ deviceId, phone, email, userId, ip, amount, studioCredits, feeOnUsage = false, ageConsent, paymentMethod = 'omt' } = {}) {
        const allocation = studioCredits === undefined ? null : priceStudioCredits(studioCredits || {}, feeOnUsage);
        if (allocation && ageConsent !== true) return { ok: false, error: 'Confirm you are 18+ or have permission from a parent or guardian.' };
        if (allocation && !allocation.ok) return allocation;
        const value = allocation ? allocation.amountUsd : Math.round(Number(amount) * 100) / 100;
        if (!Number.isFinite(value) || value < 2 || value > 200) return { ok: false, error: 'Credit amount must be between $2 and $200.' };
        const normalized = normalizePhone(phone);
        if (!isValidOmtPhone(normalized)) return { ok: false, error: 'Enter a valid sender wallet number.' };
        const uid = userId != null ? String(userId) : '';
        const emailNorm = normalizeEmail(email);
        if (!uid || !emailNorm) return { ok: false, error: 'Log in with an account email before buying credits.' };
        const store = read();
        const ownerKey = accountOwnerKey(uid);
        const payment = { id: 'credit_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'), kind: 'credits', paymentMethod, amount: value, creditAmount: value, plan: 'credits', phone: normalized, deviceId: deviceId || null, userId: uid, email: emailNorm, status: 'waiting', createdAt: new Date().toISOString(), decidedAt: null, ip: typeof ip === 'string' ? ip.trim().slice(0, 64) : null, ownerKey };
        if (allocation) {
            if (store.payments.some(p => p.plan === 'credits' && p.status === 'waiting' && paymentOwnerKey(p) === ownerKey)) {
                return { ok: false, error: 'You already have a pending credit payment.' };
            }
            payment.studioCredits = allocation;
            payment.ageConsent = true;
        }
        store.payments.unshift(payment); save(); flushSync();
        if (allocation) return { ok: true, payment };
        const each = roundUsd(value / 4);
        return { ok: true, payment, split: { chatUsd: each, studioUsd: each, mediaUsd: each, documentsUsd: each } };
    }

    function createPaymentRequest({ deviceId, plan, billingPeriod, phone, email, userId, ip, currentPlan, paymentMethod = 'omt', customPlan, feeOnUsage = false, ageConsent } = {}) {
        const planId = String(plan || '').toLowerCase();
        const def = PLAN_DEFS[planId];
        if (!def || planId === 'free') {
            return { ok: false, error: 'Choose a listed plan.' };
        }
        if (ageConsent !== true) return { ok: false, error: 'Confirm you are 18+ or have permission from a parent or guardian.' };
        const billing = billingPeriod === 'yearly' && planId !== 'custom' ? 'yearly' : 'monthly';
        let normalizedCustomPlan = null;
        let amount;
        if (planId === 'custom') {
            const result = customPlan?.priceVersion === 'credits-v2'
                ? priceCreditCustomPlan(customPlan)
                : priceCustomPlan(customPlan || {}, false, feeOnUsage);
            if (!result.ok) return result;
            normalizedCustomPlan = result;
            amount = result.amountUsd;
        } else {
            amount = billing === 'yearly' ? YEARLY_PRICES[planId] : def.priceUsd;
        }
        const normalized = normalizePhone(phone);
        if (!isValidOmtPhone(normalized)) {
            return { ok: false, error: 'Enter a valid sender wallet number.' };
        }
        const uid = userId != null ? String(userId) : '';
        // Logged-in upgrades are account-scoped; guests (if allowed) stay device-local.
        if (!uid && !deviceId) {
            return { ok: false, error: 'Missing device id.' };
        }
        const emailNorm = normalizeEmail(email);
        if (uid && !emailNorm) {
            return { ok: false, error: 'Account email required for upgrade notifications.' };
        }

        if (uid && deviceId) {
            syncAccountPlan(deviceId, uid, emailNorm);
        }

        const store = read();
        // Block duplicate waiting requests for same account (or guest device)+plan
        const existingWaiting = store.payments.find(p => {
            if (p.status !== 'waiting' || p.plan !== planId || (p.billingPeriod || 'monthly') !== billing) return false;
            if (uid) {
                return String(p.userId || '') === uid ||
                    (emailNorm && p.email === emailNorm) ||
                    (deviceId && p.deviceId === deviceId);
            }
            return p.deviceId === deviceId;
        });
        if (existingWaiting) {
            if ((existingWaiting.paymentMethod || 'omt') !== paymentMethod) {
                return { ok: false, error: 'This plan already has a request waiting for review. Check My Plan before sending another payment.' };
            }
            let emailAttached = false;
            let userAttached = false;
            if (emailNorm && !existingWaiting.email) {
                existingWaiting.email = emailNorm;
                emailAttached = true;
            }
            if (uid && String(existingWaiting.userId || '') !== uid) {
                existingWaiting.userId = uid;
                userAttached = true;
            }
            if (emailAttached || userAttached) {
                save();
                flushSync();
            }
            return {
                ok: true,
                payment: existingWaiting,
                message: 'You already have a waiting request for this plan.',
                already: true,
                emailAttached
            };
        }

        const ownerForPlan = uid ? accountOwnerKey(uid) : (deviceId || '');
        const livePlan = ownerForPlan ? (getEffectivePlan(ownerForPlan).plan || 'free') : 'free';
        const currentPlanNorm = String(currentPlan || livePlan || 'free').toLowerCase();
        const ipNorm = typeof ip === 'string' ? ip.trim().slice(0, 64) : '';
        const payment = {
            id: 'pay_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
            phone: normalized,
            paymentMethod,
            plan: planId,
            amount,
            billingPeriod: billing,
            deviceId: deviceId || null,
            userId: uid || null,
            email: emailNorm,
            status: 'waiting',
            createdAt: new Date().toISOString(),
            decidedAt: null,
            currentPlan: currentPlanNorm,
            ageConsent: true,
            customPlan: normalizedCustomPlan,
            ip: ipNorm || null,
            geo: null
        };
        store.payments.unshift(payment);
        save();
        flushSync();
        return { ok: true, payment };
    }


    function maskPhone(phone) {
        const p = normalizePhone(phone);
        if (!p) return null;
        if (p.length <= 4) return '****';
        return p.slice(0, 2) + '*'.repeat(Math.max(2, p.length - 4)) + p.slice(-2);
    }

    function mapPaymentPublic(p) {
        return {
            id: p.id,
            plan: p.plan,
            label: (PLAN_DEFS[p.plan] || {}).label || p.plan,
            amount: p.amount,
            billingPeriod: p.billingPeriod || 'monthly',
            status: p.status, // waiting | approved | declined
            createdAt: p.createdAt || null,
            decidedAt: p.decidedAt || null,
            declineReason: p.declineReason || null,
            startsAt: p.startsAt || null,
            endsAt: p.endsAt || null,
            paymentMethod: p.paymentMethod || 'omt',
            phoneMasked: maskPhone(p.phone)
        };
    }

    /** Payments for this device only (guests / legacy). */
    function listPaymentsForDevice(deviceId) {
        if (!deviceId) return [];
        return read().payments
            .filter(p => p.deviceId === deviceId)
            .map(mapPaymentPublic);
    }

    /**
     * Logged-in: all payments for this userId/email (any device).
     * Guest: device-local only.
     */
    function listPaymentsForAccount({ deviceId, userId, email } = {}) {
        const uid = userId != null ? String(userId) : '';
        const emailNorm = normalizeEmail(email);
        if (uid || emailNorm) {
            if (uid && deviceId) syncAccountPlan(deviceId, uid, emailNorm);
            return read().payments
                .filter(p => {
                    if (uid && p.userId != null && String(p.userId) === uid) return true;
                    if (emailNorm && p.email && p.email === emailNorm) return true;
                    // Include still-unattached device rows until sync runs
                    if (uid && deviceId && p.deviceId === deviceId) return true;
                    return false;
                })
                .map(mapPaymentPublic);
        }
        return listPaymentsForDevice(deviceId);
    }

    /**
     * User-facing my-plan page payload: current plan + quotas + payment requests.
     * Prefer account owner key when logged in so all devices share history/plan.
     */
    function getMyPlan(ownerOrDeviceId, opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const deviceId = options.deviceId || null;
        const userId = options.userId != null ? options.userId : null;
        const email = options.email || null;
        let ownerKey = ownerOrDeviceId || '';
        if (userId) {
            syncAccountPlan(deviceId, userId, email);
            ownerKey = accountOwnerKey(userId);
        }
        const statusUi = getPlanStatusUi(ownerKey);
        const requests = listPaymentsForAccount({ deviceId, userId, email });
        const latest = requests[0] || null;
        return {
            ok: true,
            plan: statusUi.plan,
            label: statusUi.label,
            priceUsd: statusUi.priceUsd,
            startsAt: statusUi.startsAt,
            endsAt: statusUi.endsAt,
            timezoneNote: statusUi.timezoneNote,
            quotas: statusUi.quotas,
            latestRequest: latest,
            requests,
            upgradeUrl: '/upgrade',
            myPlanUrl: '/my-plan',
            accountScoped: !!userId
        };
    }

    function formatGeoLabel(geo) {
        if (!geo || typeof geo !== 'object') return null;
        if (geo.label) return String(geo.label);
        const parts = [geo.city, geo.region, geo.country].filter(Boolean);
        return parts.length ? parts.join(', ') : null;
    }

    function getCachedGeo(ip) {
        const key = String(ip || '').trim();
        if (!key) return null;
        const entry = read().geoCache[key];
        return entry && typeof entry === 'object' ? entry : null;
    }

    function setCachedGeo(ip, geo) {
        const key = String(ip || '').trim();
        if (!key || !geo || typeof geo !== 'object') return null;
        const store = read();
        const entry = {
            city: geo.city || null,
            region: geo.region || null,
            country: geo.country || null,
            countryCode: geo.countryCode || null,
            label: formatGeoLabel(geo) || geo.label || null,
            lookedUpAt: geo.lookedUpAt || new Date().toISOString(),
            source: geo.source || 'ipwho.is'
        };
        store.geoCache[key] = entry;
        save();
        return entry;
    }

    function attachGeoToPayment(paymentId, geo) {
        const store = read();
        const payment = store.payments.find(p => p.id === paymentId);
        if (!payment) return null;
        const entry = {
            city: geo && geo.city || null,
            region: geo && geo.region || null,
            country: geo && geo.country || null,
            countryCode: geo && geo.countryCode || null,
            label: formatGeoLabel(geo) || (geo && geo.label) || null,
            lookedUpAt: (geo && geo.lookedUpAt) || new Date().toISOString(),
            source: (geo && geo.source) || 'ipwho.is'
        };
        payment.geo = entry;
        if (payment.ip) {
            store.geoCache[payment.ip] = entry;
        }
        save();
        return payment;
    }

    function mapPaymentAdmin(p) {
        const ownerKey = paymentOwnerKey(p);
        const live = ownerKey ? getEffectivePlan(ownerKey) : null;
        const cached = p.ip ? getCachedGeo(p.ip) : null;
        const geo = p.geo || cached || null;
        return {
            id: p.id,
            userId: p.userId || null,
            phone: p.phone || null,
            paymentMethod: p.paymentMethod || 'omt',
            email: p.email || null,
            plan: p.plan,
            requestedPlan: p.plan,
            currentPlan: p.currentPlan || (live && live.plan) || 'free',
            livePlan: (live && live.plan) || 'free',
            effectivePlan: p.effectivePlan || (live && live.plan) || p.plan,
            amount: p.amount,
            billingPeriod: p.billingPeriod || 'monthly',
            status: p.status,
            createdAt: p.createdAt || null,
            decidedAt: p.decidedAt || null,
            declineReason: p.declineReason || null,
            startsAt: p.startsAt || null,
            endsAt: p.endsAt || null,
            deviceId: p.deviceId || null,
            userId: p.userId || null,
            ip: p.ip || null,
            geo: geo,
            location: formatGeoLabel(geo) || (p.ip ? 'Looking up…' : '—'),
            stackMode: p.stackMode || null,
            stackedFrom: p.stackedFrom || null,
            stackedTo: p.stackedTo || null,
            capsBefore: p.capsBefore || null,
            capsDelta: p.capsDelta || null,
            capsAfter: p.capsAfter || (live && live.caps) || null,
            customPlan: p.customPlan || null,
            studioCredits: p.studioCredits || null,
            ageConsent: p.ageConsent === true
        };
    }

    function listPayments() {
        return read().payments.slice();
    }

    function listPaymentsAdmin() {
        return read().payments.slice().sort((a, b) => {
            const aTime = Date.parse(a && a.createdAt || '') || 0;
            const bTime = Date.parse(b && b.createdAt || '') || 0;
            return bTime - aTime;
        }).map(mapPaymentAdmin);
    }

    function getPayment(id) {
        return read().payments.find(p => p.id === id) || null;
    }

    function activateWhatsAppPlan({ userId, email, plan, billingPeriod, requestId, customDurationDays }) {
        const id = 'wa_' + requestId;
        const duration = customDurationDays == null ? null : customDurationDays;
        if (duration !== null && (!Number.isSafeInteger(duration) || duration < 1 || !Number.isFinite(new Date(Date.now() + duration * 86400000).getTime()))) {
            return { ok: false, error: 'Custom plan duration must be a positive whole number of days within the calendar range.' };
        }
        const store = read();
        const existing = store.payments.find(payment => payment.id === id);
        if (existing) {
            if (String(existing.userId) !== String(userId) || existing.plan !== plan || existing.billingPeriod !== billingPeriod || Number(existing.customDurationDays || 0) !== Number(duration || 0)) {
                return { ok: false, error: 'This request was already used for another purchase.' };
            }
            return approvePayment(id);
        }
        const restriction = accountRestriction(userId);
        if (restriction.flagged || restriction.spam || restriction.banned) return { ok: false, error: 'This account is restricted.' };
        const currentPlan = getEffectivePlan(accountOwnerKey(userId)).plan || 'free';
        if (PLAN_RANK[currentPlan] > PLAN_RANK[plan]) {
            return { ok: false, error: 'This account already has a higher plan.' };
        }
        const payment = {
            id, userId: String(userId), email, plan, billingPeriod, currentPlan,
            customDurationDays: duration,
            phone: null, paymentMethod: 'whatsapp',
            amount: billingPeriod === 'yearly' ? YEARLY_PRICES[plan] : PLAN_DEFS[plan].priceUsd,
            status: 'waiting', createdAt: new Date().toISOString()
        };
        store.payments.unshift(payment);
        const result = approvePayment(id);
        if (!result.ok) store.payments = store.payments.filter(item => item.id !== id);
        return result;
    }

    function grantAdminCredits({ userId, email, aiCredits, mediaCredits, durationDays, requestId, adminEmail }) {
        const ai = Number(aiCredits), media = Number(mediaCredits), days = Number(durationDays);
        if (!/^[0-9a-f-]{36}$/i.test(String(requestId || '')) ||
            !Number.isSafeInteger(ai) || !Number.isSafeInteger(media) ||
            ai < 0 || media < 0 || ai > 1000000 || media > 1000000 ||
            ai + media === 0 || !Number.isSafeInteger(days) || days < 1 ||
            !Number.isFinite(new Date(Date.now() + days * 86400000).getTime())) {
            return { ok: false, error: 'Choose whole credit amounts and a valid expiry in days.' };
        }
        const store = read();
        const id = 'admin_credit_' + requestId;
        const existing = store.creditGrants[id];
        if (existing) {
            if (existing.userId !== String(userId) || existing.aiCredits !== ai ||
                existing.mediaCredits !== media || existing.durationDays !== days) {
                return { ok: false, error: 'This request was already used for a different credit grant.' };
            }
            return { ok: true, grant: existing, already: true, credits: getCredits(accountOwnerKey(userId)) };
        }
        const restriction = accountRestriction(userId);
        if (restriction.flagged || restriction.spam || restriction.banned) {
            return { ok: false, error: 'This account is restricted.' };
        }
        const ownerKey = accountOwnerKey(userId);
        if (!ownerKey) return { ok: false, error: 'Choose an account.' };
        ensureStudioWallet(ownerKey);
        const now = new Date();
        grantStudioCreditLots(store, ownerKey, id, ai / 100, media / 100, days, now);
        const grant = {
            id, userId: String(userId), email: String(email || ''), aiCredits: ai,
            mediaCredits: media, durationDays: days, createdAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + days * 86400000).toISOString(),
            adminEmail: String(adminEmail || '')
        };
        store.creditGrants[id] = grant;
        save(); flushSync();
        return { ok: true, grant, credits: getCredits(ownerKey) };
    }

    function grantStudioCreditLots(store, ownerKey, paymentId, studioUsd, mediaUsd, expiry, startsAt, allocation) {
        const creditStore = store.credits[ownerKey] || {};
        if (!Array.isArray(creditStore.studioCustomLots)) creditStore.studioCustomLots = [];
        if (!Array.isArray(creditStore.mediaCustomLots)) creditStore.mediaCustomLots = [];
        const expiryDays = Number.isSafeInteger(expiry) && expiry > 0
            ? expiry : expiry === '30d' ? 30 : expiry === '1y' ? 365 : null;
        const creditExpiry = expiryDays == null
            ? null : new Date(startsAt.getTime() + expiryDays * 86400000).toISOString();
        const addCreditLot = (list, amountUsd, suffix) => {
            if (!(Number(amountUsd) > 0)) return;
            const lot = { id: paymentId + '_' + suffix, amountUsd: roundUsd(amountUsd), expiresAt: creditExpiry };
            if (allocation?.feeOnUsage) {
                const face = Math.round(amountUsd * 100);
                const funded = allocation[suffix + 'Service'];
                if (funded > 0) Object.assign(lot, { face, funded, service: funded });
                else return;
            }
            list.push(lot);
        };
        addCreditLot(creditStore.studioCustomLots, studioUsd, 'studio');
        addCreditLot(creditStore.mediaCustomLots, mediaUsd, 'media');
        creditStore.totalUsd = roundUsd((Number(creditStore.totalUsd) || 0) + studioUsd + mediaUsd);
        store.credits[ownerKey] = creditStore;
    }

    function approvePayment(id) {
        const store = read();
        const payment = store.payments.find(p => p.id === id);
        if (!payment) return { ok: false, error: 'Not found' };
        if (payment.status === 'approved') {
            return { ok: true, payment, already: true };
        }
        const restriction = accountRestriction(payment.userId);
        if (restriction.flagged || restriction.spam || restriction.banned) {
            return { ok: false, error: 'This account is restricted. Review it before approving payment.' };
        }
        if (payment.status !== 'waiting') return { ok: false, error: 'Only waiting payment requests can be approved.' };

        const phone = normalizePhone(payment.phone);
        const ownerKey = paymentOwnerKey(payment);
        if (!ownerKey) {
            return { ok: false, error: 'Payment has no account or device owner' };
        }
        if (payment.kind === 'credits' || payment.plan === 'credits') {
            if (payment.studioCredits) {
                const allocation = priceStudioCredits(payment.studioCredits, payment.studioCredits.feeOnUsage === true);
                if (!allocation.ok || Number(payment.amount) !== allocation.amountUsd) {
                    return { ok: false, error: 'Studio credit details do not match the requested amount.' };
                }
                const approvedAt = new Date();
                grantStudioCreditLots(store, ownerKey, payment.id, allocation.studio / 100, allocation.media / 100, allocation.expiry, approvedAt, allocation);
                payment.status = 'approved';
                payment.decidedAt = approvedAt.toISOString();
                save(); flushSync();
                return { ok: true, payment, credits: getCredits(ownerKey) };
            }
            const value = Number(payment.creditAmount || payment.amount || 0);
            if (!Number.isFinite(value) || value < 2 || value > 200) return { ok: false, error: 'Invalid credit amount' };
            const each = roundUsd(value / 4);
            const current = store.credits[ownerKey] || { totalUsd: 0, chatUsd: 0, studioUsd: 0, mediaUsd: 0, documentsUsd: 0 };
            current.totalUsd = roundUsd((current.totalUsd || 0) + value);
            current.chatUsd = roundUsd((current.chatUsd || 0) + each);
            current.studioUsd = roundUsd((current.studioUsd || 0) + each);
            current.mediaUsd = roundUsd((current.mediaUsd || 0) + each);
            current.documentsUsd = roundUsd((current.documentsUsd || 0) + each);
            store.credits[ownerKey] = current;
            payment.status = 'approved'; payment.decidedAt = new Date().toISOString();
            save(); flushSync();
            return { ok: true, payment, credits: current };
        }

        const planId = payment.plan;
        if (planId === 'custom') {
            const creditCheckout=payment.customPlan?.priceVersion==='credits-v2';
            let custom=creditCheckout
                ? priceCreditCustomPlan(payment.customPlan)
                : priceCustomPlan(payment.customPlan || {}, false, payment.customPlan?.feeOnUsage === true);
            // Honor the original quote on requests submitted before this pricing change.
            if (!creditCheckout && !payment.customPlan?.feeOnUsage && custom.ok && Math.abs(Number(payment.amount) - custom.amountUsd) > 0.001) {
                custom = priceCustomPlan(payment.customPlan || {}, true);
            }
            if (!custom.ok || Math.abs(Number(payment.amount) - Number(custom.amountUsd)) > 0.001) {
                return { ok: false, error: 'Custom plan details do not match the requested amount.' };
            }
            const startsAt = new Date();
            const endsAt = new Date(startsAt.getTime() + PAID_PERIOD_MS);
            const previousOwner = phone ? store.phoneIndex[phone] : null;
            if (previousOwner && previousOwner !== ownerKey) {
                store.subscriptions[previousOwner] = {
                    plan: 'free', phone: null, startsAt: null, endsAt: null, paymentRequestId: null,
                    caps: null, stackMode: null, replacedBy: payment.id, expiredAt: startsAt.toISOString()
                };
            }
            const previousSub = store.subscriptions[ownerKey] || null;
            store.subscriptions[ownerKey] = {
                plan: 'custom', phone, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
                paymentRequestId: payment.id, caps: cloneCaps(custom.caps), customPlan: custom,
                stackMode: 'custom', queuedSubscriptions: previousSub && Array.isArray(previousSub.queuedSubscriptions) ? previousSub.queuedSubscriptions : []
            };
            const u = store.usage[ownerKey] || emptyUsageRow(utcDayKey(), startsAt.toISOString());
            u.periodStartsAt = startsAt.toISOString();
            u.day = utcDayKey();
            u.fastSpendUsd = 0; u.thinkShareSpendUsd = 0; u.thinkingSpendUsd = 0;
            u.expert4SpendUsd = 0; u.expert16SpendUsd = 0; u.chatSpendUsd = 0;
            u.studioSpendUsd = 0; u.otherSpendUsd = 0; u.fast = 0;
            u.thinking = 0; u.expert4 = 0; u.expert16 = 0;
            u.talkPeriodKey = null;
            rollImageDay(u, utcDayKey());
            rollTalkPeriod(u, 'custom', startsAt.toISOString());
            store.usage[ownerKey] = u;

            grantStudioCreditLots(store, ownerKey, payment.id, custom.studioCreditsUsd, custom.mediaCreditsUsd, custom.expiry, startsAt, custom);
            if (phone) store.phoneIndex[phone] = ownerKey;

            payment.status = 'approved';
            payment.decidedAt = startsAt.toISOString();
            payment.startsAt = startsAt.toISOString();
            payment.endsAt = endsAt.toISOString();
            payment.stackMode = 'custom';
            payment.effectivePlan = 'custom';
            payment.capsAfter = cloneCaps(custom.caps);
            payment.customPlan = custom;
            save(); flushSync();
            return { ok: true, payment, customPlan: custom, credits: getCredits(ownerKey) };
        }
        const def = getPlanDef(planId);
        if (!def || planId === 'free') {
            return { ok: false, error: 'Invalid plan on payment' };
        }

        // Expire current owner sub if needed so stacking sees accurate state
        expireIfNeeded(ownerKey);
        const currentSub = store.subscriptions[ownerKey] || null;
        const stack = computeStackOnApprove(currentSub, planId);
        if (!stack) {
            return { ok: false, error: 'Invalid plan on payment' };
        }

        // One OMT number = one active paid plan: clear previous holder if any
        const prevOwner = phone ? store.phoneIndex[phone] : null;
        if (prevOwner && prevOwner !== ownerKey) {
            store.subscriptions[prevOwner] = {
                plan: 'free',
                phone: null,
                startsAt: null,
                endsAt: null,
                paymentRequestId: null,
                caps: null,
                stackMode: null,
                replacedBy: payment.id,
                expiredAt: new Date().toISOString()
            };
        }

        const isSameActivePlan = stack.mode === 'same_stack' && currentSub &&
            currentSub.plan === planId && Date.parse(currentSub.endsAt || 0) > Date.now();
        const customDurationDays = Number(payment.customDurationDays);
        const periodMs = Number.isSafeInteger(customDurationDays) && customDurationDays >= 1 && payment.paymentMethod === 'whatsapp'
            ? customDurationDays * 24 * 60 * 60 * 1000
            : (payment.billingPeriod === 'yearly' ? YEARLY_PERIOD_MS : PAID_PERIOD_MS);
        let startsAt;
        let endsAt;
        let effectiveStackMode = stack.mode;
        if (isSameActivePlan) {
            // Add the purchase's base allowance immediately; keep current dates and spend intact.
            const activeCaps = cloneCaps(stack.capsAfter);
            const queue = Array.isArray(currentSub.queuedSubscriptions) ? currentSub.queuedSubscriptions.slice() : [];
            const latestQueuedEnd = queue.reduce((latest, item) => Math.max(latest, Date.parse(item && item.endsAt || '') || 0), 0);
            const currentEnd = Date.parse(currentSub.endsAt || '');
            const queuedStartMs = Math.max(currentEnd, latestQueuedEnd);
            if (!Number.isFinite(new Date(queuedStartMs + periodMs).getTime())) return { ok:false, error:'Expiry date exceeds the calendar range.' };
            startsAt = new Date(queuedStartMs);
            endsAt = new Date(queuedStartMs + periodMs);
            queue.push({
                plan: planId, phone, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
                paymentRequestId: payment.id, caps: capsFromPlanId(planId),
                stackMode: 'grant_full', billingPeriod: payment.billingPeriod === 'yearly' ? 'yearly' : 'monthly',
                customDurationDays: Number.isSafeInteger(customDurationDays) ? customDurationDays : null
            });
            store.subscriptions[ownerKey] = Object.assign({}, currentSub, {
                caps: activeCaps,
                queuedSubscriptions: queue,
                stackMode: 'same_stack_queued'
            });
            effectiveStackMode = 'same_stack_queued';
        } else {
            startsAt = new Date();
            endsAt = new Date(startsAt.getTime() + periodMs);
            store.subscriptions[ownerKey] = Object.assign({
                plan: stack.plan, phone, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
                paymentRequestId: payment.id, caps: cloneCaps(stack.capsAfter), stackMode: stack.mode,
                stackedFrom: stack.fromPlan, stackedTo: stack.toPlan
            }, { queuedSubscriptions: currentSub && Array.isArray(currentSub.queuedSubscriptions) ? currentSub.queuedSubscriptions : [] });
            // Reset the allowance counters only for a genuinely new active term.
            const u = store.usage[ownerKey] || emptyUsageRow(utcDayKey(), startsAt.toISOString());
            u.periodStartsAt = startsAt.toISOString();
            u.day = utcDayKey();
            u.fastSpendUsd = 0;
            u.thinkShareSpendUsd = 0;
            u.expert16SpendUsd = 0;
            u.otherSpendUsd = 0;
            u.fast = 0;
            u.thinking = 0;
            u.expert4 = 0;
            u.expert16 = 0;
            rollImageDay(u, utcDayKey());
            u.talkPeriodKey = null;
            rollTalkPeriod(u, stack.plan, startsAt.toISOString());
            u.fastHalved = false;
            store.usage[ownerKey] = u;
        }
        if (phone) store.phoneIndex[phone] = ownerKey;

        payment.status = 'approved';
        payment.decidedAt = new Date().toISOString();
        payment.startsAt = startsAt.toISOString();
        payment.endsAt = endsAt.toISOString();
        payment.durationDays = Math.round(periodMs / (24 * 60 * 60 * 1000));
        payment.stackMode = effectiveStackMode;
        payment.stackedFrom = stack.fromPlan;
        payment.stackedTo = stack.toPlan;
        payment.capsBefore = cloneCaps(stack.capsBefore);
        payment.capsDelta = cloneCaps(stack.capsDelta);
        payment.capsAfter = cloneCaps(stack.capsAfter);
        payment.effectivePlan = stack.plan;

        save();
        flushSync();
        return {
            ok: true,
            payment,
            subscription: store.subscriptions[ownerKey],
            stacking: Object.assign({}, stack, { mode: effectiveStackMode, scheduledStartsAt: startsAt.toISOString(), scheduledEndsAt: endsAt.toISOString() })
        };
    }

    function declinePayment(id, opts) {
        const store = read();
        const payment = store.payments.find(p => p.id === id);
        if (!payment) return { ok: false, error: 'Not found' };
        if (payment.status === 'declined') {
            return { ok: true, payment, already: true };
        }
        if (payment.kind === 'credits' && payment.status !== 'waiting') return { ok: false, error: 'Approved credits require a separate refund adjustment.' };

        const reason = String((opts && opts.reason) || '').trim();
        if (!reason) {
            return { ok: false, error: 'Decline reason is required' };
        }

        payment.status = 'declined';
        payment.decidedAt = new Date().toISOString();
        payment.declineReason = reason.slice(0, 2000);

        // If this was the active approved binding, drop to Free
        const ownerKey = paymentOwnerKey(payment);
        const sub = ownerKey ? store.subscriptions[ownerKey] : null;
        if (sub && sub.paymentRequestId === payment.id) {
            const phone = normalizePhone(sub.phone);
            if (phone && store.phoneIndex[phone] === ownerKey) {
                delete store.phoneIndex[phone];
            }
            store.subscriptions[ownerKey] = {
                plan: 'free',
                phone: null,
                startsAt: null,
                endsAt: null,
                paymentRequestId: null,
                caps: null,
                stackMode: null,
                declinedAt: new Date().toISOString()
            };
        }

        save();
        flushSync();
        return { ok: true, payment };
    }

    function revokeAccountPlan(userId, options = {}) {
        const uid = String(userId || '');
        const ownerKey = accountOwnerKey(uid);
        if (!ownerKey) return { ok: false, error: 'Invalid account.' };
        expireIfNeeded(ownerKey);
        const store = read();
        const current = store.subscriptions[ownerKey] || {};
        const queued = Array.isArray(current.queuedSubscriptions) ? current.queuedSubscriptions : [];
        const hadPaidPlan = !!(current.plan && current.plan !== 'free');
        if (!hadPaidPlan && queued.length === 0) return { ok: true, alreadyFree: true, plan: 'free' };

        const revokedAt = new Date().toISOString();
        const revokedBy = String(options.by || 'admin').slice(0, 254);
        const revokedPaymentIds = new Set([
            current.paymentRequestId,
            ...queued.map(item => item && item.paymentRequestId)
        ].filter(Boolean).map(String));
        for (const item of [current, ...queued]) {
            const phone = normalizePhone(item && item.phone);
            if (phone && store.phoneIndex[phone] === ownerKey) delete store.phoneIndex[phone];
        }
        for (const payment of store.payments) {
            if (paymentOwnerKey(payment) === ownerKey && revokedPaymentIds.has(String(payment.id))) {
                payment.planRevokedAt = revokedAt;
                payment.planRevokedBy = revokedBy;
            }
        }
        store.subscriptions[ownerKey] = {
            plan: 'free',
            phone: null,
            startsAt: null,
            endsAt: null,
            paymentRequestId: null,
            caps: null,
            stackMode: null,
            queuedSubscriptions: [],
            revokedAt,
            revokedBy,
            revokedFromPlan: hadPaidPlan ? String(current.plan) : null,
            revokedPaymentRequestId: current.paymentRequestId || null
        };
        save();
        flushSync();
        return { ok: true, plan: 'free', alreadyFree: false, revokedAt };
    }

    function getPauseState() {
        const store = read();
        const settings = normalizeSettings(store.settings);
        const untilMs = settings.pauseUntil ? Date.parse(settings.pauseUntil) : NaN;
        if (settings.paused && Number.isFinite(untilMs) && untilMs <= Date.now()) {
            store.settings = Object.assign({}, settings, { paused: false, pausedAt: null, pausedBy: null, pauseUntil: null, pauseMessage: '' });
            save();
            flushSync();
            return { paused: false, pausedAt: null, pausedBy: null, pauseUntil: null, pauseMessage: '' };
        }
        return {
            paused: !!settings.paused,
            pausedAt: settings.pausedAt,
            pausedBy: settings.pausedBy,
            pauseUntil: settings.pauseUntil,
            pauseMessage: settings.pauseMessage
        };
    }

    function isPaused() {
        return getPauseState().paused;
    }

    function setPaused(paused, opts = {}) {
        const store = read();
        const next = !!paused;
        const by = opts.by ? String(opts.by).slice(0, 200) : null;
        const durationMinutes = Number(opts.durationMinutes);
        const pauseUntil = next && Number.isFinite(durationMinutes) && durationMinutes > 0
            ? new Date(Date.now() + Math.min(durationMinutes, 10080) * 60 * 1000).toISOString()
            : null;
        const pauseMessage = next ? String(opts.message || '').trim().slice(0, 500) : '';
        store.settings = normalizeSettings(store.settings);
        store.settings.paused = next;
        store.settings.pausedAt = next ? new Date().toISOString() : null;
        store.settings.pausedBy = next ? by : null;
        store.settings.pauseUntil = pauseUntil;
        store.settings.pauseMessage = pauseMessage;
        save();
        flushSync();
        return getPauseState();
    }

    function paymentTimeMs(p) {
        const t = Date.parse((p && (p.createdAt || p.decidedAt)) || '');
        return Number.isFinite(t) ? t : 0;
    }

    /**
     * Admin read-only user directory rows.
     * Merges auth accounts with plan subscriptions + best payment IP geo / device signals.
     * @param {{ accounts?: Array }} opts
     */
    function listUsersAdmin(opts) {
        const accounts = (opts && Array.isArray(opts.accounts)) ? opts.accounts : [];
        const store = read();
        const seen = new Set();
        const rows = [];

        function pickBestPayment(userId, email) {
            const uid = userId != null ? String(userId) : '';
            const emailNorm = normalizeEmail(email);
            const matched = store.payments.filter((p) => {
                if (uid && p.userId != null && String(p.userId) === uid) return true;
                if (emailNorm && p.email && p.email === emailNorm) return true;
                return false;
            });
            matched.sort((a, b) => paymentTimeMs(b) - paymentTimeMs(a));
            return matched[0] || null;
        }

        function buildRow({ userId, email, name, createdAt, updatedAt, devices }) {
            const uid = userId != null ? String(userId) : null;
            const emailNorm = normalizeEmail(email) || (email ? String(email).trim().toLowerCase() : null);
            const ownerKey = uid ? accountOwnerKey(uid) : null;
            const effective = ownerKey ? getEffectivePlan(ownerKey) : { plan: 'free' };
            const pay = pickBestPayment(uid, emailNorm);
            const deviceList = Array.isArray(devices) ? devices : [];
            const latestLink = deviceList[0] || null;
            const deviceId = (latestLink && latestLink.deviceId) || (pay && pay.deviceId) || null;
            const deviceSource = latestLink
                ? 'device_links'
                : (pay && pay.deviceId ? 'payment' : null);
            const geo = (pay && (pay.geo || (pay.ip && getCachedGeo(pay.ip)))) || null;
            const location = formatGeoLabel(geo) || null;
            const locationSource = location
                ? (pay && pay.geo ? 'payment_geo' : (pay && pay.ip ? 'geo_cache' : null))
                : null;

            const usage = adminUsageSnapshot(ownerKey);
            const featureUsage = ownerKey ? getFeatureUsage(ownerKey) : null;
            const creditWallet = ownerKey ? getCredits(ownerKey) : null;
            const feedbackStats = ownerKey ? getFeedbackStats(ownerKey) : { likes: 0, dislikes: 0, total: 0 };
            return {
                id: uid || null,
                email: emailNorm || null,
                name: name || null,
                plan: (effective && effective.plan) || 'free',
                device: deviceId || null,
                deviceSource: deviceSource,
                deviceLinkedAt: (latestLink && latestLink.linkedAt) || null,
                deviceCount: deviceList.length,
                location: location,
                locationLabel: location || (pay && pay.ip ? ('IP ' + pay.ip) : '—'),
                locationSource: locationSource || (pay && pay.ip ? 'payment_ip' : null),
                ip: (pay && pay.ip) || null,
                geo: geo,
                createdAt: createdAt || null,
                updatedAt: updatedAt || null,
                lastPaymentAt: (pay && pay.createdAt) || null,
                todayTokens: usage.todayTokens,
                todaySpendUsd: usage.todaySpendUsd,
                todayProviderReportedSpendUsd: usage.todayProviderReportedSpendUsd,
                todayTokenRatedSpendUsd: usage.todayTokenRatedSpendUsd,
                todayEstimatedSpendUsd: usage.todayEstimatedSpendUsd,
                todayGrokSpendUsd: usage.todayGrokSpendUsd,
                todayOpenaiSpendUsd: usage.todayOpenaiSpendUsd,
                todayDeepseekSpendUsd: usage.todayDeepseekSpendUsd,
                totalTokens: usage.totalTokens,
                totalSpendUsd: usage.totalSpendUsd,
                totalProviderReportedSpendUsd: usage.totalProviderReportedSpendUsd,
                totalTokenRatedSpendUsd: usage.totalTokenRatedSpendUsd,
                totalEstimatedSpendUsd: usage.totalEstimatedSpendUsd,
                totalGrokSpendUsd: usage.totalGrokSpendUsd,
                totalOpenaiSpendUsd: usage.totalOpenaiSpendUsd,
                totalDeepseekSpendUsd: usage.totalDeepseekSpendUsd,
                tokensToday: usage.todayTokens,
                dollarsToday: usage.todaySpendUsd,
                tokensTotal: usage.totalTokens,
                dollarsTotal: usage.totalSpendUsd,
                grokSpendToday: usage.todayGrokSpendUsd,
                openaiSpendToday: usage.todayOpenaiSpendUsd,
                grokSpendTotal: usage.totalGrokSpendUsd,
                openaiSpendTotal: usage.totalOpenaiSpendUsd,
                deepseekSpendToday: usage.todayDeepseekSpendUsd,
                deepseekSpendTotal: usage.totalDeepseekSpendUsd,
                imagineSearchesToday: usage.imagineSearchesToday || 0,
                imagineSearchesCap: usage.imagineSearchesCap || 0,
                imagineImagesToday: usage.imagineImagesToday || 0,
                imagineImagesCap: usage.imagineImagesCap || 0,
                imagineVideosToday: usage.imagineVideosToday || 0,
                imagineVideosCap: usage.imagineVideosCap || 0,
                todayTalkSeconds: usage.todayTalkSeconds || 0,
                talkSecondsUsed: usage.talkSecondsUsed || 0,
                talkCapSeconds: usage.talkCapSeconds || 0,
                talkMinutesCap: usage.talkMinutesCap || 0,
                talkPeriod: usage.talkPeriod || 'weekly',
                featureUsage: featureUsage,
                videoGenerationsToday: featureUsage ? featureUsage.videos.today : 0,
                videoGenerationsTotal: featureUsage ? featureUsage.videos.total : 0,
                generatedImagesToday: featureUsage ? featureUsage.images.today : 0,
                generatedImagesTotal: featureUsage ? featureUsage.images.total : 0,
                documentsToday: featureUsage ? featureUsage.documents.today : 0,
                documentsTotal: featureUsage ? featureUsage.documents.total : 0,
                codeToday: featureUsage ? featureUsage.code.today : 0,
                codeTotal: featureUsage ? featureUsage.code.total : 0,
                availableStudioAiCredits: creditWallet ? creditWallet.available.studioAi : 0,
                availableMediaCredits: creditWallet ? creditWallet.available.media : 0,
                feedbackLikes: feedbackStats.likes,
                feedbackDislikes: feedbackStats.dislikes
            };
        }

        for (const acc of accounts) {
            const uid = acc && acc.id != null ? String(acc.id) : '';
            if (!uid) continue;
            seen.add('u:' + uid);
            const emailNorm = normalizeEmail(acc.email) || (acc.email ? String(acc.email).trim().toLowerCase() : null);
            if (emailNorm) seen.add('e:' + emailNorm);
            rows.push(buildRow({
                userId: uid,
                email: acc.email,
                name: acc.name,
                createdAt: acc.createdAt,
                updatedAt: acc.updatedAt,
                devices: acc.devices
            }));
        }

        // Payment-only emails (no auth row yet) — still durable customer signals.
        const payEmails = new Map();
        for (const p of store.payments) {
            const emailNorm = normalizeEmail(p.email);
            if (!emailNorm) continue;
            if (seen.has('e:' + emailNorm)) continue;
            if (p.userId != null && seen.has('u:' + String(p.userId))) continue;
            const prev = payEmails.get(emailNorm);
            if (!prev || paymentTimeMs(p) > paymentTimeMs(prev)) {
                payEmails.set(emailNorm, p);
            }
        }
        for (const [emailNorm, p] of payEmails) {
            seen.add('e:' + emailNorm);
            rows.push(buildRow({
                userId: p.userId || null,
                email: emailNorm,
                name: null,
                createdAt: p.createdAt || null,
                updatedAt: p.decidedAt || p.createdAt || null,
                devices: p.deviceId ? [{ deviceId: p.deviceId, linkedAt: p.createdAt || null }] : []
            }));
        }

        rows.sort((a, b) => {
            const ta = Date.parse(a.updatedAt || a.createdAt || a.lastPaymentAt || '') || 0;
            const tb = Date.parse(b.updatedAt || b.createdAt || b.lastPaymentAt || '') || 0;
            return tb - ta;
        });
        return rows;
    }

    return {
        PLAN_DEFS,
        PLAN_RANK,
        OMT_DESTINATION,
        utcDayKey,
        utcWeekKey,
        estimateTalkSeconds,
        normalizePhone,
        isValidOmtPhone,
        computeStackOnApprove,
        getEffectivePlan,
        getStatus,
        getPlanPublic,
        getPlanStatusUi,
        adminUsageSnapshot,
        checkChatAllowed,
        checkImageAllowed,
        recordImage,
        checkImagineAllowed,
        recordImagine,
        getOfficeDocumentAllowance,
        recordOfficeDocumentExport,
        checkTalkAllowed,
        recordTalk,
        recordSpend,
        recordUsage,
        releaseUsage,
        markFastHalved,
        resolveUsageKind,
        poolForKind,
        modesForPlan,
        remainingFor,
        demoteToFree,
        maybeDemoteIfExhausted,
        costFromProviderUsage,
        estimateCostFromTexts,
        normalizeProvider,
        createPaymentRequest,
        listPayments,
        listPaymentsAdmin,
        listPaymentsForDevice,
        listPaymentsForAccount,
        getCachedGeo,
        setCachedGeo,
        attachGeoToPayment,
        formatGeoLabel,
        syncAccountPlan,
        accountOwnerKey,
        getMyPlan,
        getPayment,
        getCredits,
        hasBoughtMediaCredits,
        accountRestriction, updateAccountRestriction, flagExcessivePayments, listAccountRestrictions,
        consumeCredits,
        debitAiModelUsage,
        commitStudioPublication,
        withStudioPublicationWrite: enqueuePgWrite,
        getServiceCredits,
        refundCredits,
        reserveMemoryCredit,
        settleMemoryCredit,
        getMemoryUsage,
        recordMessageFeedback,
        listFeedbackAdmin,
        getFeedbackStats,
        getFeatureUsage,
        recordFeatureUsage,
        createCreditRequest,
        approvePayment,
        activateWhatsAppPlan,
        grantAdminCredits,
        declinePayment,
        revokeAccountPlan,
        getPauseState,
        isPaused,
        setPaused,
        listUsersAdmin,
        listGuestUsageAdmin,
        recordGuestMessage,
        getGuestMessagesSent,
        recordSiteVisitor,
        getSiteVisitorStats,
        flushSync,
        flushAsync,
        initPersistence,
        getPersistenceInfo: () => ({
            source: persistenceSource,
            pg: pgEnabled,
            filePath
        }),
        filePath
    };
}

function adminTokenFromPasskey(passkey) {
    if (!passkey) return null;
    return crypto.createHmac('sha256', 'goldenspaceai-admin-v1')
        .update(String(passkey))
        .digest('hex');
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    header.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx === -1) return;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    });
    return out;
}

function isAdminAuthed(req, passkey) {
    const expected = adminTokenFromPasskey(passkey);
    if (!expected) return false;
    const cookies = parseCookies(req);
    if (cookies.gsa_admin === expected) return true;
    const header = (req.headers['x-admin-passkey'] || '').toString();
    if (header && header === passkey) return true;
    return false;
}

module.exports = {
    createPlansStore,
    getProductPricingContext,
    priceStudioCredits,
    priceCustomPlan,
    priceCreditCustomPlan,
    SHARED_AI_CREDITS_ENABLED,
    adminTokenFromPasskey,
    parseCookies,
    isAdminAuthed,
    PLAN_DEFS,
    PLAN_RANK,
    utcDayKey,
    utcWeekKey,
    estimateTalkSeconds,
    computeStackOnApprove,
    capsFromPlanId,
    deltaCaps,
    addCaps,
    cloneCaps,
    poolForKind,
    modesForPlan,
    OMT_DESTINATION,
    costFromProviderUsage,
    estimateCostFromTexts,
    normalizeProvider,
    MODEL_PRICING,
    DEFAULT_PRICING
};

