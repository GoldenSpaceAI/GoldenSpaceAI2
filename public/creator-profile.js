'use strict';
const byId=id=>document.getElementById(id);
const make=(tag,text)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;return el};
async function read(path){
    const options={credentials:'same-origin',cache:'no-store'};
    let response=await fetch(path,options);
    for(const delay of [800,1800]){
        if(![502,503,504].includes(response.status))break;
        await new Promise(resolve=>setTimeout(resolve,delay));
        response=await fetch(path,options);
    }
    if(response.status===401){location.replace('/login?next=%2Fprofile');throw Error('Sign in required');}
    if(!response.ok)throw Error('Could not load account data');
    return response.json();
}
async function showPlan(){
    try{
        const data=await read('/api/plan-status');
        byId('plan').textContent=(data.label||data.plan||'Current')+' plan';
        for(const quota of data.quotas||[]){
            if(quota.percent==null||!Number.isFinite(Number(quota.percent)))continue;
            const value=Math.min(100,Math.max(0,Number(quota.percent)));
            const metric=make('article');metric.className='metric';metric.style.setProperty('--fill',value+'%');
            const ring=make('div');ring.className='ring';ring.setAttribute('aria-hidden','true');ring.append(make('span',Math.round(value)+'%'));
            const body=make('div'),line=make('div');line.className='line';line.append(make('i'));
            body.append(make('strong',quota.label||quota.id),make('br'),make('small',quota.displayMeta||value+'% used'),line);metric.append(ring,body);byId('metrics').append(metric);
        }
        if(!byId('metrics').children.length)byId('metrics').textContent='No percentage allowances are available for this plan.';
    }catch(_){byId('plan').textContent='Plan usage is temporarily unavailable.'}
}
const groups={image:'Images',video:'Videos',presentation:'Presentations',document:'Documents',code:'Games and code'};
let offset=0;
function addAsset(asset){
    if(!Object.hasOwn(groups,asset.kind))return;
    let grid=byId('group-'+asset.kind);
    if(!grid){
        grid=make('div');grid.className='media-grid';grid.id='group-'+asset.kind;
        byId('library').append(make('h3',groups[asset.kind]),grid);
    }
    const card=make('article');card.className='asset';
    const title=String(asset.title||({image:'Generated image',video:'Generated video',document:'Document',presentation:'Presentation',code:'Code project'})[asset.kind]);
    if(asset.url){
        let url;try{url=new URL(asset.url,location.origin)}catch(_){}
        const image=asset.kind==='image'&&url?.protocol==='https:';
        const video=asset.kind==='video'&&url?.origin===location.origin&&url.pathname.startsWith('/api/studio/videos/');
        if(image||video){
            const media=make(image?'img':'video');
            if(image){media.loading='lazy';media.alt=title;media.referrerPolicy='no-referrer'}
            else {media.controls=true;media.preload='none';media.playsInline=true}
            media.src=url.href;card.append(media);
        }
    }
    card.append(make('strong',title));
    if(asset.project_id){
        const link=make('a','Open in Work');link.href='/?'+new URLSearchParams({mode:'work',project:asset.project_id,chat:asset.chat_id||'',asset:String(asset.n)});card.append(link);
    }
    grid.append(card);
}
async function loadMedia(){
    const more=byId('more');more.disabled=true;
    try{
        const page=await read('/api/profile/media?offset='+offset);
        for(const asset of page.items)addAsset(asset);
        offset+=page.items.length;more.hidden=!page.more;more.textContent='Load more';
        byId('status').textContent=offset?'':'Your saved creations will appear here after you generate something in Work.';
    }catch(_){byId('status').textContent='Could not load your creations.';more.hidden=false;more.textContent='Retry'}
    finally{more.disabled=false}
}
byId('more').onclick=loadMedia;
showPlan();loadMedia();
read('/api/credits').then(data=>{
    const available=data.credits?.available;
    const ai=available?.ai ?? available?.studioAi;
    const media=available?.media;
    if(!Number.isFinite(ai)||!Number.isFinite(media))return;
    const label=available?.ai==null?'Studio AI':'AI';
    const format=new Intl.NumberFormat(undefined,{maximumFractionDigits:4});
    byId('balance').textContent=label+' credits · '+format.format(ai);
    byId('aiCreditLabel').textContent=label+' credits left';
    byId('aiCredits').textContent=format.format(ai);
    byId('mediaCredits').textContent=format.format(media);
    byId('creditBalances').hidden=false;
    if(available.ai!=null){
        const section=make('section');section.className='profile-credit-balances';
        section.setAttribute('aria-label','AI credits spent by model');
        for(const [id,label] of [['fast','Fast'],['thinking','Thinking'],['expert4','Expert 4'],['expert16','Expert 16']]){
            const row=make('div');
            row.append(make('span',label+' · credits spent'),make('strong',format.format(Number(data.credits.modelCreditSpend?.[id])||0)));
            section.append(row);
        }
        byId('creditBalances').after(section);
    }
}).catch(()=>{});
