'use strict';
const workCards=[
    ['flashcards','◈','Flashcards','Practice with a deck','Describe your topic'],
    ['exam','✓','Practice exam','Build a timed test','Describe your exam topic'],
    ['presentation','▤','Presentation','Design a slide deck','Describe your presentation'],
    ['document','▧','Document','Write a Word document','Describe your document'],
    ['code','◇','Game or code','Build a playable project','Describe your game or app'],
    ['image','✦','AI image','Generate a visual','Describe your image'],
    ['video','▷','AI video','Generate a short clip','Describe your video'],
    ['search','⌕','Find media','Find photos and clips','Describe what you want to find'],
    ['model3d','◇','AI 3D model','Generate a GLB model','Describe the 3D model you want']
];
const launcherPaths = ["M6 3h14v15H6z M3 7v14h13 M10 8h6 M10 12h4","M5 4h14v17H5z M9 3h6v3H9z M8 13l3 3 5-6","M3 4h18v13H3z M12 17v4 M8 21h8 M7 13l4-4 3 2 3-4","M5 3h9l5 5v13H5z M14 3v6h5 M9 13h6 M9 17h4","M7 7l-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16","M3 4h18v16H3z M3 17l6-6 5 5 3-3 4 4 M15 8h1v1h-1z","M3 6h12v12H3z M15 10l6-3v10l-6-3","M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6"];
const videoJobIdPattern = /^vid_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const videoJobLabels = {
    queued:'Starting video…', generating:'Generating video…', downloading:'Downloading the generated video…',
    assembling:'Joining the scenes…', saving:'Saving the video…', recovering:'Video generated. Retrying the save…'
};
function nativeWorkCards(){
    return '<div class="native-work-cards">'+workCards.filter(([id]) => id !== 'model3d').map(([id,icon,title,description],index)=>
        '<button type="button" onclick="chooseWorkTool(this.dataset.tool)" data-tool="'+id+'" aria-pressed="false"><span class="tool-mark" aria-hidden="true"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="'+launcherPaths[index]+'"/></svg></span><span class="tool-copy"><strong>'+title+'</strong><small>'+description+'</small></span></button>').join('')+'</div>';
}
function chooseWorkTool(tool){
    const card=workCards.find(item=>item[0]===tool);
    if(!card||isSending)return;
    if(tool==='video'&&window.GoldenoVideo?.openIfPaused())return;
    if(tool==='flashcards'||tool==='exam'){studyTool(tool);return;}
    clearComposerTool(true);
    nativeWorkTool=tool;
    showComposerTool(tool,card[2]);
    const input=document.getElementById('messageInput');
    input.placeholder=card[4];
    input.focus();
}
function workToolFor(text){
    if(/^(?:please )?(?:edit|revise|retouch)\s+(?:the|this|that|my)\s+image\b/i.test(text))return 'edit-image';
    if(/^(?:please )?(?:find|search for|look up)\s+.{0,60}\b(?:photos?|images?|videos?|clips?)\b/i.test(text))return 'search';
    if(window.GoldenoVideo?.isRequest(text))return 'video';
    return /^(?:please )?(?:generate|create|make|draw)\s+(?:me\s+)?(?:an?\s+)?(?:AI\s+)?(image)\b/i.exec(text)?.[1]?.toLowerCase();
}
function safeMediaUrl(value,kind){
    if (typeof value !== 'string' || !value.trim()) return '';
    try{
        const url=new URL(value,location.origin);
        if(url.origin===location.origin&&kind==='video'&&/^\/api\/studio\/videos\/[\w-]+$/.test(url.pathname))return url.href;
        if(url.protocol==='https:'&&(kind==='image'||(kind==='video'&&url.hostname==='videos.pexels.com')))return url.href;
    }catch(_){}
    return '';
}
let modelViewerLoader;
function previewWorkModel(button) {
    const viewer = document.createElement('model-viewer');
    viewer.setAttribute('src', button.dataset.url);
    viewer.setAttribute('camera-controls', '');
    viewer.setAttribute('touch-action', 'pan-y');
    viewer.setAttribute('alt', 'Generated 3D model');
    viewer.style.cssText = 'display:block;width:min(680px,80vw);height:min(440px,55dvh);background:#baae9426;border-radius:12px';
    const stage = document.createElement('div');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading 3D preview…';
    const download = document.createElement('a');
    download.href = button.dataset.url;
    download.download = 'goldeno-model.glb';
    download.textContent = 'Download GLB';
    viewer.addEventListener('load', () => { status.textContent = 'Drag to rotate. Scroll or pinch to zoom.'; });
    viewer.addEventListener('error', () => { status.textContent = 'Preview unavailable. You can still download the GLB.'; });
    stage.append(viewer, status, download);
    openNativePreview('3D model preview', stage);
    if (!modelViewerLoader) {
        modelViewerLoader = import('https://ajax.googleapis.com/ajax/libs/model-viewer/4.4.0/model-viewer.min.js')
            .catch(error => { modelViewerLoader = null; throw error; });
    }
    modelViewerLoader.catch(() => { status.textContent = 'Preview unavailable. You can still download the GLB.'; });
}
function generatedWorkMedia(media){
    return media&&!Array.isArray(media.items)&&['image','video'].includes(media.kind)&&safeMediaUrl(media.url,media.kind);
}
function renderGeneratedWorkMedia(media,url){
    const video=media.kind==='video',src=escapeAttr(url);
    const title=video?'Generated video':media.edited?'Edited image':'Generated image';
    const aspect=media.format==='9:16'?'9:16':media.format==='16:9'?'16:9':'';
    const details=video?[
        media.model==='heavy'?'Heavy':media.model==='lite'?'Lite':'',
        [5,8,15,30,60].includes(Number(media.duration))?Number(media.duration)+' sec':'',
        ['480p','720p','1080p'].includes(media.quality)?media.quality:'',
        aspect
    ].filter(Boolean).join(' · '):'';
    const icon=video?'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>':'<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m4 16 5-5 4 4 2-2 5 5"/><circle cx="16" cy="9" r="1"/>';
    const stage=video?'':'<button type="button" class="work-result-image" data-url="'+src+'" data-kind="image" onclick="previewWorkMedia(this)" aria-label="Open image preview"><img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="'+src+'" alt="Generated image"></button>';
    const keep='<button type="button" data-url="'+src+'" data-kind="'+(video?'video':'image')+'" onclick="window.GoldenoStudioChat?.openMedia(this)">Preview &amp; share</button>';
    const actions=keep+(video
        ? '<a href="'+src+'" target="_blank" rel="noopener noreferrer">Open video</a><a href="'+escapeAttr(videoDownloadUrl(url))+'" download>Download video</a>'
        : '<button type="button" data-url="'+src+'" data-kind="image" onclick="previewWorkMedia(this)">Open preview</button>');
    return '<section class="work-media-result" aria-label="'+title+'"><header class="work-result-heading"><span class="work-result-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'+icon+'</svg></span><div><strong>'+title+'</strong>'+(details?'<small>'+details+'</small>':'')+'</div></header>'+stage+
        '<footer class="work-result-actions">'+actions+'</footer></section>';
}
function videoDownloadUrl(value){
    const url=new URL(value,location.origin);
    if(url.origin===location.origin)url.searchParams.set('download','1');
    return url.href;
}
function renderWorkMedia(media){
    if(media.kind==='video-job'&&videoJobIdPattern.test(media.jobId||'')){
        return '<section class="work-media-result" aria-label="Video request"><header class="work-result-heading"><div><strong>Video request</strong><small>Reference '+escapeAttr(media.jobId)+'</small></div></header>'+
            '<footer class="work-result-actions"><button type="button" data-job-id="'+escapeAttr(media.jobId)+'" onclick="checkWorkVideo(this)">Check video</button></footer></section>';
    }
    if (media.kind === 'model3d' && /^\/api\/studio\/3d-models\/[a-f0-9-]{36}$/i.test(media.url || '')) {
        const src = escapeAttr(media.url);
        return '<section class="work-media-result"><header class="work-result-heading"><strong>3D model</strong></header>'+
            '<div class="work-result-actions"><button type="button" data-url="'+src+'" data-kind="model3d" onclick="window.GoldenoStudioChat?.openMedia(this)">Preview &amp; share</button>'+
            '<button type="button" data-url="'+src+'" onclick="previewWorkModel(this)">Open 3D preview</button>'+
            '<a href="'+src+'" download="goldeno-model.glb">Download GLB</a></div></section>';
    }
    const generated=generatedWorkMedia(media);
    if(generated)return renderGeneratedWorkMedia(media,generated);
    const items = (Array.isArray(media.items) ? media.items : []).filter(item => item && safeMediaUrl(item.url,item.kind));
    if (!items.length) return '';
    const cards = items.map(item => {
        const src = escapeAttr(safeMediaUrl(item.url,item.kind));
        const video = item.kind === 'video';
        const poster = video ? safeMediaUrl(item.poster,'image') : safeMediaUrl(item.poster || item.url,'image');
        const author = escapeAttr(String(item.photographer || 'Pexels contributor'));
        const duration = Number(item.duration);
        const durationLabel = video && Number.isFinite(duration) && duration > 0 ? Math.round(duration) + ' sec' : '';
        const image = poster ? '<img loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="" src="'+escapeAttr(poster)+'">' : '';
        const badge = video ? '<span class="find-media-play" aria-hidden="true">▶</span>' : '';
        const source = safeMediaUrl(item.source,'image');
        const attribution = source && new URL(source).hostname === 'www.pexels.com'
            ? '<a href="'+escapeAttr(source)+'" target="_blank" rel="noopener noreferrer">'+author+' ↗</a>' : '<span>'+author+'</span>';
        return '<article class="find-media-card"><button type="button" class="find-media-preview" data-url="'+src+
            '" data-kind="'+(video?'video':'image')+'" onclick="previewWorkMedia(this)" aria-label="Preview '+(video?'video':'image')+' by '+author+'">'+
            image+badge+(durationLabel?'<span class="find-media-duration">'+durationLabel+'</span>':'')+
            '</button><div class="find-media-credit">'+attribution+'</div></article>';
    });
    return '<section class="find-media-results" aria-label="Find Media results"><header><strong>'+
        (items[0].kind==='video'?'Video clips':'Photos')+'</strong><span>'+items.length+' from Pexels</span></header>'+
        '<div class="find-media-grid">'+cards.join('')+'</div></section>';
}
async function workRequest(path,signal,body){
    const response=await apiFetch(path,body?{method:'POST',body:JSON.stringify(body),signal}:{cache:'no-store',signal});
    const data=await response.json().catch(()=>({}));
    if(!response.ok){
        const error=new Error(data.message||data.error||'Work is temporarily unavailable. Please try again.');
        error.status=response.status;
        error.started=data.started;
        error.code=data.code;
        throw error;
    }
    return data;
}
function updateWorkVideo(chatId,message,content,media=message.workMedia){
    const chat=chats[chatId];
    if(!chat)return;
    const index=chat.messages.indexOf(message);
    if(index<0)return;
    message.content=content;
    message.workMedia=media;
    if(currentChatId===chatId){
        const existing=document.querySelector('#messagesContainer .message[data-index="'+index+'"]');
        if(existing)existing.replaceWith(renderMessage(message,index,true));
    }
    saveChats();
    void syncChatToServer(chatId);
}
function showWorkVideoResult(chatId,message,result){
    if(result.status==='completed'&&safeMediaUrl(result.videoUrl,'video')){
        updateWorkVideo(chatId,message,'Generated video',{...message.workMedia,kind:'video',url:result.videoUrl});
        const asked=chats[chatId]?.messages[chats[chatId].messages.indexOf(message)-1]?.content;
        void window.GoldenoStudio?.showMedia({kind:'video',url:result.videoUrl},asked,currentChatId===chatId);
        void loadPlanStatus();
        return true;
    }
    if(result.status==='failed'){
        updateWorkVideo(chatId,message,result.error||'GoldenoAI could not confirm the finished video.');
        void loadPlanStatus();
        return true;
    }
    return false;
}
async function checkWorkVideo(button){
    const jobId=button.dataset.jobId;
    const chatId=currentChatId;
    const message=chats[chatId]?.messages.find(item=>item.workMedia?.kind==='video-job'&&item.workMedia.jobId===jobId);
    if(!message||!videoJobIdPattern.test(jobId))return;
    button.disabled=true;
    try{
        const result=await workRequest('/api/studio/video-status/'+encodeURIComponent(jobId),AbortSignal.timeout(12000));
        if(!showWorkVideoResult(chatId,message,result))updateWorkVideo(chatId,message,videoJobLabels[result.status]||'Video status is temporarily unavailable.');
    }catch(error){
        updateWorkVideo(chatId,message,error.status===404?'No saved video is available for this request yet.':'Video status is temporarily unavailable. Check again in a moment.');
    }finally{
        button.disabled=false;
    }
}
function confirmWorkMedia(tool,wallet,signal,animate){
    const dialog=document.createElement('dialog');
    dialog.className='native-media-dialog';
    dialog.setAttribute('aria-labelledby','mediaConfirmTitle');
    dialog.innerHTML='<form method="dialog"><h2 id="mediaConfirmTitle">'+ (tool==='video'?'Generate video':tool==='edit-image'?'Edit image':tool==='model3d'?'Generate 3D model':'Generate image') +'</h2>'+
        (tool==='video'?'<div class="native-video-options"><label>Model<select name="model"><option value="lite">Lite</option><option value="heavy">Heavy</option></select></label><label>Quality<select name="quality"><option>480p</option><option>720p</option><option>1080p</option></select></label><label>Duration<select name="duration"><option value="5">5 seconds</option><option value="8">8 seconds</option><option value="15">15 seconds</option><option value="30">30 seconds · two scenes</option><option value="60">60 seconds · four scenes</option></select></label><label>Format<select name="format"><option>16:9</option><option>9:16</option></select></label></div>':'')+
        (tool==='model3d'?'<div class="native-video-options"><label>Model finish<select name="tier"><option value="lite">Without texture</option><option value="heavy">With texture</option></select></label></div>':'')+
        '<p role="status" class="native-quote"></p><div class="native-preview-actions"><button value="cancel">Cancel</button><button value="generate">Confirm &amp; generate</button></div></form>';
    const form=dialog.querySelector('form');
    const settings=()=>Object.fromEntries(new FormData(form));
    const quote=()=>{
        if(tool==='model3d')return wallet.mediaQuotes?.model3dTiers?.[settings().tier];
        if(tool!=='video')return tool==='edit-image'?wallet.mediaQuotes?.imageEdit:wallet.mediaQuotes?.image;
        const {model,quality,duration}=settings();
        const prices=wallet.mediaQuotes?.videoModels?.[model]||(model==='lite'?wallet.mediaQuotes?.video:null);
        return prices?.[quality+':'+duration];
    };
    const planName=value=>({plus:'Plus',pro:'Pro',max:'Max'})[value?.requiredPlan]||'';
    // Mark what an upgrade would unlock.
    const markLocked=()=>{
        if(tool!=='video'&&tool!=='model3d')return;
        for(const select of form.querySelectorAll('select:not([name=format])'))for(const option of select.options){
            option.dataset.label??=option.textContent;
            option.value=option.value;
            // Judge each option by itself, so choosing Heavy does not relabel every length.
            const chosen={model:animate?settings().model:'lite',quality:'480p',duration:'5',[select.name]:option.value};
            const value=tool==='model3d'?wallet.mediaQuotes?.model3dTiers?.[chosen.tier]:wallet.mediaQuotes?.videoModels?.[chosen.model]?.[chosen.quality+':'+chosen.duration];
            option.textContent=option.dataset.label+(value?.locked?' · '+planName(value):'');
        }
    };
    const update=()=>{
        const value=quote();
        markLocked();
        if(value?.locked){
            const link=document.createElement('a');
            link.href='/upgrade';
            link.textContent='See plans';
            form.querySelector('p').replaceChildren(value.requiredPlan==='max'?'Included with Max. ':'Included with '+planName(value)+' and above. ',link);
        }else form.querySelector('p').textContent=value?value.credits+' Media credits · '+wallet.available.media+' available':tool==='model3d'?'This 3D option is currently unavailable.':'Price unavailable';
        form.querySelector('[value=generate]').disabled=!value?.affordable;
    };
    if(animate){
        // The picture keeps its own shape, and one clip is the longest a single picture can drive.
        form.querySelector('h2').textContent='Make the picture move';
        form.querySelector('[name=format]').closest('label').hidden=true;
        for(const option of [...form.querySelector('[name=duration]').options])if(Number(option.value)>15)option.remove();
    }
    form.onchange=update;
    update();
    document.body.append(dialog);
    return new Promise(resolve=>{
        const cancel=()=>dialog.close('cancel');
        signal.addEventListener('abort',cancel,{once:true});
        dialog.onclose=()=>{
            signal.removeEventListener('abort',cancel);
            const value=quote();
            const result=dialog.returnValue==='generate'&&value?.affordable?{...settings(),quotedCredits:value.credits}:null;
            dialog.remove();
            resolve(result);
        };
        dialog.showModal();
    });
}
async function sendWorkMedia(tool,text,picture){
    const id=currentChatId,chat=chats[id],input=document.getElementById('messageInput');
    if(!chat||isSending)return;
    // "animate" is the video tool starting from a picture.
    const animate=tool==='animate';
    if(animate){
        if(window.GoldenoVideo?.openIfPaused())return;
        tool='video';
    }
    const controller=new AbortController();
    streamAbort=controller;
    setSending(true);
    let thinking,started=false,videoMessage;
    const append=(role,content,workMedia)=>{
        const message={role,content,workMedia,conversationMode:'work',timestamp:new Date().toISOString()};
        chat.messages.push(message);
        if(currentChatId===id)renderMessage(message,chat.messages.length-1);
        saveChats();
        void syncChatToServer(id);
        return message;
    };
    try{
        let media;
        let options;
        const source=tool==='edit-image'?chat.messages.findLast(message=>message.workMedia?.kind==='image')?.workMedia.url:null;
        if(tool==='edit-image'&&!source)throw Error('Generate an image in this conversation first.');
        if(tool!=='search'){
            const wallet=await workRequest('/api/studio/credits',controller.signal);
            options=await confirmWorkMedia(tool,wallet,controller.signal,animate);
            if(!options)return;
        }
        clearComposerTool();
        input.value='';autoGrow(input);
        append('user',text);
        const isImage=tool==='image'||tool==='edit-image';
        if(currentChatId===id){
            if(isImage)thinking=showThinkingIndicator('thinking',{
                kind:'image',stages:[tool==='edit-image'?'Editing the image':'Generating the image','Preparing the preview']
            });
            else if(tool==='video')thinking=showThinkingIndicator('thinking',{
                kind:'video',stages:['Preparing video','Generating video','Preparing playback']
            });
            else if(tool==='model3d')thinking=showThinkingIndicator('thinking',{
                kind:'model3d',stages:['Starting 3D generation','Generating your 3D model','Saving your 3D model']
            });
            else thinking=showThinkingIndicator('Searching for media');
        }
        if(tool==='image'||tool==='edit-image'){
            const result=await workRequest(source?'/api/studio/edit-image':'/api/studio/generate-image',controller.signal,{prompt:text,...options,...(source?{imageUrl:source}:{})});
            advanceCreationProgress(thinking,1);
            media={kind:'image',url:result.image.url,edited:tool==='edit-image'};
        }else if(tool==='video'){
            const jobId='vid_'+crypto.randomUUID();
            const duration=Number(options.duration);
            videoMessage=append('ai','Starting video…',{kind:'video-job',jobId,quality:options.quality,duration,format:options.format,model:options.model});
            let result;
            try{
                result=await workRequest('/api/studio/generate-video',AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),{prompt:text,...options,duration,jobId,...(animate?{imageUrl:picture}:{})});
            }catch(error){
                if(controller.signal.aborted)throw error;
                if(error.code==='video_generation_paused'){
                    updateWorkVideo(id,videoMessage,error.message,null);
                    if(window.GoldenoVideo)window.GoldenoVideo.openNotice();
                    else location.assign('/video-paused');
                    return;
                }
                if(error.started===false||error.status>=400&&error.status<500){
                    updateWorkVideo(id,videoMessage,error.message,null);
                    return;
                }
                // The server may have received the paid request before the connection dropped.
            }
            advanceCreationProgress(thinking,1);
            const deadline=Date.now()+(Number(result?.pollTimeoutMs)||(result?18*60000:30000));
            while(Date.now()<deadline&&!controller.signal.aborted){
                await new Promise(resolve=>setTimeout(resolve,4000));
                let status;
                try{
                    status=await workRequest('/api/studio/video-status/'+encodeURIComponent(jobId),AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]));
                }catch(error){
                    if(controller.signal.aborted)throw error;
                    if(error.status===401||error.status===403)throw Error('Sign in to check this video request.');
                    continue;
                }
                if(showWorkVideoResult(id,videoMessage,status))return;
                const label=videoJobLabels[status.status];
                const statusLabel=document.getElementById(thinking)?.querySelector('.thinking-status');
                if(label&&statusLabel)statusLabel.textContent=label;
            }
            updateWorkVideo(id,videoMessage,'GoldenoAI hasn’t confirmed this video yet. Check the original request for updates.');
            return;
        }else if(tool==='model3d'){
            const result=await workRequest('/api/studio/generate-3d',controller.signal,{prompt:text,...options});
            started=true;
            advanceCreationProgress(thinking,1);
            const deadline=Date.now()+26*60*1000;
            while(Date.now()<deadline&&!controller.signal.aborted){
                await new Promise(resolve=>setTimeout(resolve,5000));
                let status;
                try{
                    status=await workRequest('/api/studio/3d-status/'+encodeURIComponent(result.id),controller.signal);
                }catch(error){
                    if(controller.signal.aborted||!(error instanceof TypeError||error.status===408||error.status===429||error.status>=500))throw error;
                    continue;
                }
                const card=document.getElementById(thinking);
                if(status.takingLonger&&card?._creationStep===1){
                    const label=card.querySelector('.thinking-status');
                    if(label.textContent!=='Tripo is still generating your model…')label.textContent='Tripo is still generating your model…';
                }
                if(status.status==='failed')throw Error(status.error||'3D generation failed.');
                if(status.status==='completed'){media={kind:'model3d',url:status.url};break;}
                updateModelProgress(thinking,status.progress);
            }
            if(!media)throw Error('GoldenoAI lost the status connection before it could confirm your model.');
        }else{
            const clips=/\b(?:video|clips?)\b/i.test(text);
            const result=await workRequest('/api/imagine/search?type='+(clips?'video':'photo')+'&query='+encodeURIComponent(text.replace(/^(?:find|search for)\s+/i,'')),controller.signal);
            const results = Array.isArray(result.results) ? result.results : [];
            media = { items: results.filter(Boolean).map(item => ({
                kind: clips ? 'video' : 'image',
                url: clips ? item.preview : item.image || item.preview,
                poster: clips ? item.poster : item.preview,
                photographer: item.photographer,
                source: item.pexelsUrl,
                duration: item.duration
            })).filter(item => safeMediaUrl(item.url,item.kind)).slice(0,8) };
        }
        append('ai',tool==='search'?(media.items.length?'I found '+(media.items[0].kind==='video'?'these clips.':'these photos.'):'No media found. Try a different keyword or specify photos or video clips.'):(media.kind==='video'?'Generated video':media.kind==='model3d'?'Your 3D model is ready.':media.edited?'Edited image':'Generated image'),media);
        if(media.kind)void window.GoldenoStudio?.showMedia(media,text,currentChatId===id);
        void loadPlanStatus();
    }catch(error){
        if(videoMessage)updateWorkVideo(id,videoMessage,controller.signal.aborted?'Stopped waiting. Check this request to see when your video is ready.':error.message);
        else if(controller.signal.aborted){if(started)append('ai','Preview stopped. The 3D job may still finish.');}
        else if(thinking)append('ai',error.message);
        else showToast(error.message,'err');
    }finally{
        if(thinking)removeThinkingIndicator(thinking);
        if(streamAbort===controller){streamAbort=null;setSending(false);}
    }
}

function openNativePreview(title,content,{image=false,actions=[]}={}){
    const dialog=document.createElement('dialog');
    dialog.className='native-media-dialog native-artifact-preview';
    if(image)dialog.classList.add('native-image-viewer');
    if(content.tagName==='VIDEO')dialog.classList.add('native-video-viewer');
    dialog.setAttribute('aria-label',title);
    const head=document.createElement('header'),heading=document.createElement('h2'),close=document.createElement('button');
    heading.textContent=title;
    close.textContent='Close';
    close.onclick=()=>dialog.close();
    close.type='button';
    const tools=document.createElement('div');
    tools.className='native-preview-actions';
    tools.append(...actions,close);
    head.append(heading,tools);
    dialog.append(head,content);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    document.body.append(dialog);
    dialog.showModal();
}
function previewWorkMedia(button){
    const kind=button.dataset.kind;
    const url=safeMediaUrl(button.dataset.url,kind);
    if(!url)return;
    if(kind==='video'){
        const video=document.createElement('video');
        video.controls=true;
        video.playsInline=true;
        video.preload='metadata';
        video.src=url;
        const inline=button.closest('.work-media-result')?.querySelector('video');
        if(inline&&!inline.paused)inline.pause();
        openNativePreview('Video preview',video);
        return;
    }
    const stage=document.createElement('div');
    stage.className='native-image-stage';
    stage.setAttribute('aria-busy','true');
    const status=document.createElement('p');
    status.className='native-image-status';
    status.setAttribute('role','status');
    status.textContent='Loading image…';
    const image=document.createElement('img');
    image.alt='Image preview';
    image.referrerPolicy='no-referrer';
    image.decoding='async';
    image.hidden=true;
    const zoom=document.createElement('button');
    zoom.type='button';
    zoom.textContent='Zoom in';
    zoom.disabled=true;
    zoom.onclick=()=>{
        const enlarged=stage.classList.toggle('zoomed');
        zoom.textContent=enlarged?'Fit image':'Zoom in';
        if(!enlarged){stage.scrollTop=0;stage.scrollLeft=0}
    };
    const original=document.createElement('a');
    original.textContent='Open original';
    original.href=url;
    original.target='_blank';
    original.rel='noopener noreferrer';
    image.onload=()=>{
        stage.removeAttribute('aria-busy');
        status.remove();
        image.hidden=false;
        zoom.disabled=false;
    };
    image.onerror=()=>{
        stage.removeAttribute('aria-busy');
        status.textContent='This image could not be loaded. Try opening the original.';
    };
    stage.append(status,image);
    openNativePreview('Image preview',stage,{image:true,actions:[original,zoom]});
    image.src=url;
}
function previewWorkDocument(index){
    const artifact=chats[currentChatId]?.messages[index]?.documentArtifact;
    if(!artifact)return;
    const list=document.createElement('div');
    list.className='native-document-preview';
    const slides=artifact.formats?.includes('pptx');
    for(const [index,section] of (artifact.slides||[]).entries()){
        const page=document.createElement('section'),title=document.createElement('h3');
        title.textContent=section.title||(slides?'Slide ':'Section ')+(index+1);
        page.append(title);
        if(section.body){const body=document.createElement('p');body.textContent=section.body;page.append(body)}
        if(Array.isArray(section.bullets)&&section.bullets.length){
            const points=document.createElement('ul');
            for(const bullet of section.bullets){const line=document.createElement('li');line.textContent=bullet;points.append(line)}
            page.append(points);
        }
        list.append(page);
    }
    openNativePreview(artifact.title||'Document preview',list);
}

function mountCreationProgress(message,{stages,kind}){
    message.classList.add('creation-progress');
    message._creationStages=stages;
    const indicator=message.querySelector('.thinking-indicator');
    const elapsed=document.createElement('span');
    elapsed.className='creation-elapsed';
    elapsed.setAttribute('aria-live','off');
    indicator.querySelector('.thinking-row').append(elapsed);
    const started=performance.now();
    const updateClock=()=>{
        const seconds=Math.floor((performance.now()-started)/1000);
        elapsed.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
        elapsed.setAttribute('aria-label',seconds+' seconds elapsed');
    };
    updateClock();
    message._creationClock=setInterval(()=>{
        if(!message.isConnected){clearInterval(message._creationClock);return}
        updateClock();
    },1000);
    const intro=document.createElement('div');
    intro.className='creation-intro';
    intro.hidden=true;
    indicator.prepend(intro);
    if(kind==='image'||kind==='video'){
        const canvas=document.createElement('div');
        canvas.className='image-generation-canvas';
        canvas.setAttribute('aria-hidden','true');
        const drawing=kind==='video'?'<path d="m19 16 14 8-14 8z"/>':'<path d="m8 33 9-9a2 2 0 0 1 3 0l6 6 4-4a2 2 0 0 1 3 0l7 7"/><circle cx="31" cy="18" r="2.5"/>';
        canvas.innerHTML='<span class="image-generation-glow"></span><span class="image-generation-mark"><svg viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="8" width="34" height="32" rx="6"/>'+drawing+'</svg></span>';
        indicator.append(canvas);
    }
    if(kind==='model3d'){
        message.classList.add('model-generation');
        const progress=document.createElement('div');
        progress.className='model-progress';
        progress.setAttribute('role','progressbar');
        progress.setAttribute('aria-label','3D generation');
        progress.setAttribute('aria-valuenow','0');
        const dots=document.createElement('div');
        dots.className='model-progress-dots';
        dots.setAttribute('aria-hidden','true');
        for(let i=0;i<100;i++)dots.append(document.createElement('span'));
        const number=document.createElement('span');
        number.className='model-progress-number';
        number.textContent='0%';
        number.setAttribute('aria-hidden','true');
        progress.append(dots,number);
        indicator.append(progress);
    }
    const details=document.createElement('details');
    details.className='creation-timeline';
    const summary=document.createElement('summary');
    summary.textContent='View progress';
    const list=document.createElement('ol');
    for(const stage of stages){
        const row=document.createElement('li');
        row.textContent=stage;
        list.append(row);
    }
    details.append(summary,list);
    indicator.append(details);
    advanceCreationProgress(message.id,0);
}
function updateModelProgress(id,value){
    const progress=document.getElementById(id)?.querySelector('.model-progress');
    if(!progress)return;
    const previous=Number(progress.getAttribute('aria-valuenow'));
    const percent=Math.max(previous,Math.min(100,Math.floor(Number(value)||0)));
    if(percent===previous)return;
    progress.setAttribute('aria-valuenow',String(percent));
    progress.querySelector('.model-progress-number').textContent=percent+'%';
    const dots=progress.querySelector('.model-progress-dots').children;
    for(let i=previous;i<percent;i++)dots[i].classList.add('filled');
    if(percent===100)advanceCreationProgress(id,2);
}
function advanceCreationProgress(id,step){
    const message=document.getElementById(id);
    if(!message?._creationStages?.[step]||message._creationStep>=step)return;
    message._creationStep=step;
    message.querySelector('.thinking-status').textContent=message._creationStages[step]+'…';
    message.querySelectorAll('.creation-timeline li').forEach((row,index)=>{
        if(index===step)row.setAttribute('aria-current','step');
        else row.removeAttribute('aria-current');
        row.classList.toggle('step-complete',index<step);
    });
}
function renderCompletedCreation(stages){
    if(!Array.isArray(stages)||!stages.length)return '';
    return '<details class="creation-timeline creation-complete"><summary>View completed steps</summary><ol>'+
        stages.map(stage=>'<li class="step-complete">'+escapeHtmlRaw(stage)+'</li>').join('')+'</ol></details>';
}

function updateCreationReply(id,reply){
    if(!reply)return;
    const intro=document.getElementById(id)?.querySelector('.creation-intro');
    if(!intro||!intro.hidden)return;
    intro.textContent=reply;
    intro.hidden=false;
}

function paintWorkCode(id,source){
    const progress=document.getElementById(id)?.querySelector('.creation-timeline');
    if(!progress||!source)return;
    let pre=progress.querySelector('.work-stream-code pre');
    if(!pre){
        const box=document.createElement('div');
        const label=document.createElement('span');
        pre=document.createElement('pre');
        box.className='work-stream-code';
        label.className='live-code-title';
        label.textContent='Live code';
        pre.append(document.createElement('code'));
        box.append(label,pre);
        progress.append(box);
        progress.addEventListener('toggle',()=>{
            if(progress.open&&pre._followCode!==false)pre.scrollTop=pre.scrollHeight;
        });
    }
    if(progress.open&&pre.clientHeight){
        pre._followCode=pre.scrollHeight-pre.clientHeight-pre.scrollTop<=24;
    }
    pre.firstElementChild.textContent=source;
    if(progress.open&&pre._followCode!==false)pre.scrollTop=pre.scrollHeight;
}
