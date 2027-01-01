'use strict';

/**
 * Which plan unlocks which media tool. Credits are the only limit on how much
 * someone makes: there are no daily or monthly counts here.
 */
const RANK = { free: 0, plus: 1, pro: 2, max: 3 };
const LABEL = { plus: 'Plus', pro: 'Pro', max: 'Max' };

function highest(...plans) {
    return plans.reduce((top, plan) => RANK[plan] > RANK[top] ? plan : top, 'free');
}

/** The lowest plan that includes this clip. */
function videoPlan(model, quality, duration) {
    return highest('plus',
        model === 'heavy' || duration > 30 ? 'max' : 'free',
        quality === '1080p' || duration > 15 ? 'pro' : 'free');
}

/** 3D models with texture need Pro. */
function modelPlan(tier) {
    return tier === 'heavy' ? 'pro' : 'plus';
}

/**
 * Bought credits and Custom plans are paid for too, so they open the Pro media tools.
 * Max keeps the Heavy model and one-minute videos.
 */
function mediaLevel(plan, hasBoughtMedia = false) {
    return highest(RANK[plan] ? plan : 'free', plan === 'custom' || hasBoughtMedia ? 'pro' : 'free');
}

function includes(level, requiredPlan) {
    return (RANK[level] || 0) >= RANK[requiredPlan];
}

function lockedError(requiredPlan, thing) {
    return {
        code: 'plan_required', requiredPlan, upgradeUrl: '/upgrade', started: false,
        error: thing + (requiredPlan === 'max' ? ' is included with Max.' : ' is included with ' + LABEL[requiredPlan] + ' and above.') +
            ' No credits were used. See plans at goldenoai.com/upgrade.'
    };
}

module.exports = { LABEL, videoPlan, modelPlan, mediaLevel, includes, lockedError };
