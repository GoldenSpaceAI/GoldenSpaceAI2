(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory(require('./presentation-design'));else root.PresentationComposer=factory(root.PresentationDesign);})(typeof globalThis!=='undefined'?globalThis:this,function(Design){
'use strict';
const W=1280,H=720;
const clean=(v,n=240)=>String(v==null?'':v).replace(/\*\*|__|\x60/g,'').replace(/\s+/g,' ').trim().slice(0,n);
const list=(a,n=4)=>Array.isArray(a)?a.map(x=>clean(x,160)).filter(Boolean).slice(0,n):[];
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hex=s=>/^#?[a-f\d]{6}$/i.test(String(s))?'#'+String(s).replace('#',''):'#FFFFFF';
function image(value){if(!value||typeof value!=='object')return null;try{const u=new URL(value.url);if(u.protocol!=='https:'||u.hostname!=='images.pexels.com')return null;return {url:u.href,width:Number(value.width)||1200,height:Number(value.height)||900,credit:clean(value.credit,100),source:clean(value.source,1000)};}catch(_){return null;}}
function normalize(s){
 s=Object.assign({},s||{});
 s.title=clean(s.title,110)||'Untitled';s.subtitle=clean(s.subtitle,180);s.body=clean(s.body,270);s.eyebrow=clean(s.eyebrow,55);
 s.bullets=list(s.bullets);s.leftBullets=list(s.leftBullets,3);s.rightBullets=list(s.rightBullets,3);
 s.leftTitle=clean(s.leftTitle,65);s.rightTitle=clean(s.rightTitle,65);s.stat=clean(s.stat,35);s.quote=clean(s.quote,250);s.attribution=clean(s.attribution,90);
 const design=s.design||{};
 s.design={
  cover:['left','right','center','band'].includes(design.cover)?design.cover:'',
  surface:['base','tint'].includes(design.surface)?design.surface:'',
  emphasis:['primary','secondary'].includes(design.emphasis)?design.emphasis:'',
  headline:['serif','sans'].includes(design.headline)?design.headline:''
 };
 s.scene=normalizeScene(s.scene);
 s.imageQuery=clean(s.imageQuery,90);s.image=image(s.image);s.highlights=Design.highlights(s);
 s.diagram=s.diagram&&typeof s.diagram==='object'?{kind:s.diagram.kind==='hub'?'hub':'flow',center:clean(s.diagram.center,50),nodes:(Array.isArray(s.diagram.nodes)?s.diagram.nodes:[]).slice(0,4).map(x=>({label:clean(x.label,48),detail:clean(x.detail,120)})).filter(x=>x.label)}:null;
 s.milestones=(Array.isArray(s.milestones)?s.milestones:[]).slice(0,4).map(x=>({label:clean(x.label,30),detail:clean(x.detail,140)})).filter(x=>x.label&&x.detail);
 s.chart=s.chart&&typeof s.chart==='object'?{unit:clean(s.chart.unit,25),source:clean(s.chart.source,160),items:(Array.isArray(s.chart.items)?s.chart.items:[]).slice(0,5).map(x=>({label:clean(x.label,55),value:Number(x.value)})).filter(x=>x.label&&Number.isFinite(x.value)&&x.value>=0)}:null;
 return s;
}
function choose(s,i,total){
 if(total>1&&i===0)return 'cover';
 if(s.layout==='quote'&&s.quote&&s.attribution)return 'quote';
 if(s.layout==='chart'&&s.chart&&s.chart.items.length>1)return 'chart';
 if(s.layout==='stat'&&s.stat&&/[0-9٠-٩]/.test(s.stat))return 'stat';
 if(s.layout==='compare'&&s.leftBullets.length&&s.rightBullets.length)return 'compare';
 if(s.diagram&&s.diagram.nodes.length>1)return 'diagram';
 if(s.milestones.length>1)return 'timeline';
 if(['timeline','process'].includes(s.layout)&&s.bullets.length>1)return s.layout;
 if(s.image&&['image','cover','content','editorial'].includes(s.layout))return 'image';
 if(s.layout==='closing'&&i===total-1)return 'closing';
 return 'editorial';
}
// Keep the design deterministic so preview, editing and PowerPoint share it.
const contentLayouts=['cards','split','stack','columns'];
function designSeed(deck){
 if(deck.designSeed!=null && Number.isInteger(Number(deck.designSeed)))return Math.abs(Number(deck.designSeed))%96;
 const key=deck.title||deck.slides?.[0]?.title||'Presentation';
 let hash=0;
 for(const character of key)hash=(Math.imul(hash,31)+character.codePointAt(0))>>>0;
 return hash%96;
}
function layoutFor(deck,slides,index){
 const seed=designSeed(deck);
 let previous='',ordinal=0;
 for(let i=0;i<=index;i++){
  const base=choose(normalize(slides[i]),i,slides.length);
  if(base!=='editorial'){previous=base;continue}
  const fallback=(seed+(seed%2?-ordinal:ordinal)+ordinal*4)%4;
  const preferred=deck.designOffset?-1:contentLayouts.indexOf(slides[i]?.layout);
  const candidate=preferred<0?fallback:preferred;
  previous=contentLayouts[candidate]===previous?contentLayouts[(candidate+1)%4]:contentLayouts[candidate];
  ordinal++;
 }
 return previous;
}
function same(a,b){return clean(a).toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')===clean(b).toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
function lines(text,width,size){
 let used=0,count=1;for(const word of String(text).split(/\s+/)){const ww=Array.from(word).reduce((n,c)=>n+(c.charCodeAt(0)>1500?.66:/[MW@]/.test(c)?.85:/[il.,'!]/.test(c)?.27:.53),0)*size;if(used&&used+ww>width){count++;used=ww;}else used+=ww+size*.3;}return count;
}
// The model supplies the scene; only validated drawing primitives reach either renderer.
function normalizeScene(scene){
 if(!scene||!Array.isArray(scene.elements))return null;
 const isColor=value=>typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value);
 if(!isColor(scene.background))return null;
 const elements=[];
 for(const element of scene.elements.slice(0,40)){
  if(!element||!['text','rect','image'].includes(element.type))continue;
  const {type,x,y,w,h}=element;
  if(![x,y,w,h].every(Number.isFinite)||x<0||y<0||w<=0||h<=0||x+w>W||y+h>H)continue;
  const item={type,x,y,w,h};
  if(type==='image'){elements.push(item);continue}
  if(!isColor(element.color))continue;
  item.color=element.color;
  if(type==='text'){
   item.text=clean(element.text,500);
   if(!item.text||!Number.isFinite(element.size)||element.size<14||element.size>144)continue;
   item.size=element.size;
   item.font=['Arial','Georgia','Verdana','Courier New','Trebuchet MS'].includes(element.font)?element.font:'Arial';
   item.bold=element.bold===true;
   item.align=['l','ctr','r'].includes(element.align)?element.align:'l';
  }
  elements.push(item);
 }
 return elements.some(e=>e.type==='text')?{background:scene.background,elements}:null;
}
const scenePrompt='You are the author and art director of a complete presentation. Return strict compact JSON with title and slides. Every slide must have title, optional imageQuery (literal photo search terms, only with an image element), and scene: {background:"#RRGGBB",elements:[...]}. You design the actual 1280 by 720 canvas, not a preset. Each element has type, x, y, w, h in pixels and must fit the canvas. Use rect with color for shapes, bars, and dividers; image to position one relevant photo; text with color, text, size (14–144 px), optional font (Arial, Georgia, Verdana, Courier New, Trebuchet MS), bold, and align (l, ctr, r). Colors must be #RRGGBB. Draw back to front. Include all visible wording as text elements, including the headline. Use 4–10 elements per slide, with more only when meaningful. Give the deck an original visual concept rooted in its subject. Vary hierarchy, placement, scale, and rhythm across slides. Write specific takeaways and concrete examples; skip generic section titles, filler, repeated phrasing, and stock introductions. Check contrast, leave breathing room, and size every box for its text. Build diagrams with labelled shapes when helpful. Use numeric charts only with real data; never invent evidence. Match the requested slide count and language. Return JSON only.';
function compose(deck,index,palette){
 const p={bg:hex(palette.bg),alt:hex(palette.alt||palette.bg),card:hex(palette.card||palette.alt||palette.bg),accent:hex(palette.accent),accent2:hex(palette.accent2||palette.accent),text:hex(palette.text),body:hex(palette.body||palette.text),muted:hex(palette.muted||palette.body||palette.text)};
 const all=Array.isArray(deck.slides)?deck.slides:[],s=normalize(all[index]),layout=layoutFor(deck,all,index),els=[];
 const serif=s.design.headline?s.design.headline==='serif':['heritage','editorial','royal'].includes(deck.theme),font=serif?'Georgia':'Arial',bodyFont='Arial',rtl=/[\u0600-\u06ff]/.test(s.title+s.body),align=rtl?'r':'l';
 const custom=normalizeScene(s.scene);
 if(custom&&!deck.designOffset){
  const elements=custom.elements.flatMap((e,i)=>{
   if(e.type==='image'&&!s.image)return [];
   const rtl=e.type==='text'&&/[\u0600-\u06ff]/.test(e.text);
   return [{...e,id:i+1,image:s.image,rtl,marks:[],field:e.type==='text'?'scene.elements.'+i+'.text':''}];
  });
  return {width:W,height:H,background:custom.background,layout:'custom',elements};
 }
 const seed=designSeed(deck),coverChoice=['left','right','center','band'].indexOf(s.design.cover);
 const variant=coverChoice>=0&&!deck.designOffset?coverChoice:Math.floor(seed/4)%4;
 const bg=s.design.surface==='tint'||layout==='split'?p.alt:p.bg,ink=p.text;let n=0;
 function txt(text,x,y,w,h,size=24,opts={}){
  if(!text)return;let actual=size;const value=String(text);while(actual>(opts.min||size*.8)&&lines(value,w,actual)*actual*1.16>h)actual-=1;
  els.push({type:'text',id:++n,text:value,x,y,w,h,size:actual,font:opts.display?font:bodyFont,color:opts.color||p.body,bold:!!opts.bold,align:opts.align||align,marks:opts.marks===false?[]:s.highlights,field:opts.field||'',role:opts.role||'',rtl});
 }
 function rect(x,y,w,h,color){els.push({type:'rect',id:++n,x,y,w,h,color});}
 function line(x,y,w,h,color=p.muted){els.push({type:'line',id:++n,x,y,w,h,color});}
 function img(im,x,y,w,h){els.push({type:'image',id:++n,x,y,w,h,image:im});}
 function heading(){if(s.eyebrow)txt(s.eyebrow,64,40,1050,26,15,{color:p.accent,bold:true,field:'eyebrow'});txt(s.title,64,89,1152,116,48,{display:true,bold:true,color:ink,field:'title',role:'title'});}
 function intro(y=210,w=1080){const v=s.subtitle||s.body;if(v)txt(v,64,y,w,76,24,{color:p.muted,field:s.subtitle?'subtitle':'body'});}
 function point(text,x,y,w,h,field,color=p.accent,number){
  const split=text.match(/^([^:：]{3,48})[:：]\s*(.+)$/);
  if(number!=null)txt(String(number).padStart(2,'0'),x,y,42,38,22,{bold:true,color,marks:false});
  const xx=number!=null?x+60:x;
  if(split){txt(split[1],xx,y,w-(xx-x),48,27,{bold:true,color:ink});txt(split[2],xx,y+51,w-(xx-x),h-51,23,{field,color:p.body});els[els.length-1].prefix=split[1]+': ';}
  else txt(text,xx,y,w-(xx-x),h,27,{field,color:p.body});
 }
 if(layout==='cover'){
  const mirrored=variant===1||variant===3;
  const wide=variant>=2&&!s.image;
  const textX=s.image&&mirrored?590:68;
  const tw=s.image?610:wide?1060:900;
  const alignCover=wide?'ctr':align;
  if(s.image)img(s.image,mirrored?0:760,0,520,H);
  else if(wide)rect(0,92,W,512,p.alt);
  else {rect(1010,0,270,H,p.alt);rect(1010,0,10,H,p.accent);}
  const x=wide?110:textX;
  if(s.eyebrow)txt(s.eyebrow,x,110,tw,36,17,{color:p.accent,bold:true,field:'eyebrow',align:alignCover});
  txt(s.title||deck.title,x,175,tw,245,wide?84:76,{display:true,bold:true,color:ink,field:'title',role:'title',min:48,align:alignCover});
  const sub=s.subtitle||deck.subtitle||s.body;
  if(sub)txt(sub,x,458,tw,115,28,{color:p.body,field:s.subtitle?'subtitle':'body',align:alignCover});
  line(wide?525:x,620,wide?230:Math.min(tw,345),1,p.accent);
 }else if(layout==='image'){
  img(s.image,720,0,560,H);if(s.eyebrow)txt(s.eyebrow,64,42,600,26,15,{color:p.accent,bold:true,field:'eyebrow'});
  txt(s.title,64,101,600,170,50,{display:true,bold:true,color:ink,field:'title',role:'title'});
  const points=s.bullets.length?s.bullets:[s.body||s.subtitle].filter(Boolean);
  points.slice(0,3).forEach((v,i)=>{line(64,319+i*99,596,1,p.muted);txt(v,64,339+i*99,596,78,24,{field:s.bullets.length?'bullets.'+i:'body'});});
 }else if(layout==='diagram'){
  heading();intro(205);const nodes=s.diagram.nodes;
  if(s.diagram.kind==='hub'){
   const cx=640,cy=463;const pos=[[64,320],[898,320],[64,519],[898,519]];
   nodes.forEach((v,i)=>{const [x,y]=pos[i];if(i%2)line(cx+150,cy,x-(cx+150),y+32-cy,p.muted);else line(x+318,y+32,cx-150-(x+318),cy-(y+32),p.muted);});
   rect(cx-150,cy-62,300,124,p.accent);txt(s.diagram.center||s.title,cx-130,cy-39,260,80,30,{bold:true,color:p.bg,align:'ctr',field:'diagram.center',marks:false});
   nodes.forEach((v,i)=>{const [x,y]=pos[i];txt(v.label,x,y,318,48,28,{bold:true,color:i%2?p.accent2:p.accent,field:'diagram.nodes.'+i+'.label'});txt(v.detail,x,y+52,318,95,22,{field:'diagram.nodes.'+i+'.detail'});});
  }else{
   const count=nodes.length,col=1152/count;
   nodes.forEach((v,i)=>{const x=64+i*col;rect(x,338,col-24,65,i%2?p.card:p.alt);txt(v.label,x+16,354,col-56,45,25,{bold:true,color:ink,field:'diagram.nodes.'+i+'.label'});if(i<count-1)line(x+col-22,371,20,1,p.accent);txt(v.detail,x,437,col-32,150,23,{field:'diagram.nodes.'+i+'.detail'});});
  }
 }else if(layout==='compare'){
  heading();intro();line(640,320,1,293,p.muted);
  [[s.leftTitle,s.leftBullets,64,'left',p.accent],[s.rightTitle,s.rightBullets,700,'right',p.accent2]].forEach(([label,items,x,key,color])=>{
   txt(label,x,315,510,48,31,{bold:true,color,field:key+'Title'});items.forEach((v,i)=>txt(v,x,389+i*78,510,69,24,{field:key+'Bullets.'+i}));
  });
 }else if(layout==='timeline'||layout==='process'){
  heading();intro();const steps=s.milestones.length?s.milestones:s.bullets.map((v,i)=>({label:String(i+1).padStart(2,'0'),detail:v})),col=1152/steps.length;
  line(66,398,1100,1,p.muted);
  steps.forEach((v,i)=>{const x=64+i*col;rect(x,391,14,14,p.accent);txt(v.label,x,321,col-22,52,32,{bold:true,color:p.accent,field:s.milestones.length?'milestones.'+i+'.label':''});txt(v.detail,x,430,col-60,170,23,{field:s.milestones.length?'milestones.'+i+'.detail':'bullets.'+i});});
 }else if(layout==='chart'){
  heading();intro();const items=s.chart.items,max=Math.max(...items.map(x=>x.value),1),gap=290/items.length;
  items.forEach((v,i)=>{const y=310+i*gap;txt(v.label,64,y,260,gap-8,23,{field:'chart.items.'+i+'.label'});rect(355,y+4,Math.max(3,v.value/max*650),24,i%2?p.accent2:p.accent);txt(String(v.value)+(s.chart.unit?' '+s.chart.unit:''),1036,y-3,174,gap-8,23,{bold:true,color:ink,field:'chart.items.'+i+'.value',marks:false});});
  if(s.chart.source)txt(s.chart.source,64,624,1140,28,14,{color:p.muted,field:'chart.source'});
 }else if(layout==='stat'){
  heading();txt(s.stat,64,300,540,170,s.stat.length>8?64:s.stat.length>5?86:112,{color:p.accent,bold:true,field:'stat',marks:false,min:48});
  const body=s.body||s.subtitle;txt(body,68,482,500,125,26,{color:p.muted,field:s.body?'body':'subtitle'});
  s.bullets.slice(0,3).forEach((v,i)=>{line(705,305+i*104,500,1,p.muted);txt(v,705,325+i*104,500,85,25,{field:'bullets.'+i});});
 }else if(layout==='quote'){
  if(s.eyebrow)txt(s.eyebrow,80,64,1110,26,15,{color:p.accent,bold:true,field:'eyebrow'});
  txt('“'+s.quote+'”',80,185,1110,330,51,{display:true,color:ink,field:'quote',min:38});line(84,559,90,2,p.accent);txt(s.attribution,199,542,950,50,24,{color:p.accent,field:'attribution'});
 }else if(layout==='closing'){
  heading();const body=s.body||s.subtitle;txt(body,64,232,980,110,32,{color:p.muted,field:s.body?'body':'subtitle'});
  s.bullets.slice(0,3).forEach((v,i)=>{line(64,381+i*83,1146,1,p.muted);point(v,64,401+i*83,1146,65,'bullets.'+i,p.accent,i+1);});
 }else{
  const points=s.bullets;
  const summary=s.subtitle||s.body;
  if(layout==='split'){
   rect(0,0,492,H,p.card);
   rect(0,0,8,H,p.accent);
   txt(s.eyebrow,60,56,368,36,16,{color:p.accent,field:'eyebrow'});
   txt(s.title,60,126,365,250,48,{display:true,bold:true,color:ink,field:'title',role:'title'});
   if(points.length&&!points.some(v=>same(v,summary)))txt(summary,60,425,365,170,23,{field:s.subtitle?'subtitle':'body'});
   if(points.length)points.forEach((v,i)=>{
    const y=92+i*136;
    line(552,y,650,1,p.muted);
    point(v,554,y+18,646,106,'bullets.'+i,p.accent);
   });
   else {
    if(s.subtitle&&s.body&&!same(s.subtitle,s.body))txt(s.subtitle,60,425,365,170,23,{field:'subtitle'});
    txt(s.body||s.subtitle,552,190,645,340,38,{field:s.body?'body':'subtitle',display:true});
   }
  }else{
   heading();
   if(points.length&&!points.some(v=>same(v,summary)))intro(212);
   if(!points.length){
    if(s.subtitle&&s.body&&!same(s.subtitle,s.body))intro(207);
    rect(64,272,1152,322,p.card);
    txt(s.body||s.subtitle||s.stat,104,324,1072,220,38,{field:s.body?'body':s.subtitle?'subtitle':'stat',display:true,color:ink});
   }else{
    points.forEach((v,i)=>{
     const count=points.length;
     const columns=layout==='cards'?Math.min(2,count):layout==='columns'?count:1;
     const tall=layout==='columns';
     const w=(1152-(columns-1)*16)/columns;
     const x=64+(i%columns)*(w+16);
     const h=tall?308:Math.min(150,Math.floor(340/Math.ceil(count/columns))-12);
     const y=288+Math.floor(i/columns)*(h+12);
     rect(x,y,w,h,layout==='stack'?p.alt:p.card);
     rect(x,y,tall?w:4,tall?4:h,(i+Number(s.design.emphasis==='secondary'))%2?p.accent2:p.accent);
     txt(v,x+20,y+(tall?36:10),w-40,h-(tall?62:20),tall?28:layout==='stack'?22:25,
      {field:'bullets.'+i,min:layout==='stack'?15:18,color:p.body});
    });
   }
  }
 }
 if(s.image&&['cover','image'].includes(layout)&&s.image.credit){
  const x=layout==='image'?720:(variant===1||variant===3)?0:760;
  rect(x,655,layout==='image'?560:520,65,p.bg);
  txt('Pexels / '+s.image.credit,x+20,675,320,20,12,{color:p.muted,marks:false});
 }
 txt(String(index+1).padStart(2,'0')+' / '+String(all.length).padStart(2,'0'),1120,675,96,24,13,{color:p.muted,align:'r',marks:false});
 return {width:W,height:H,background:bg,layout,elements:els};
}
function html(scene){
 return '<div class="deck-scene" style="background:'+scene.background+'">'+scene.elements.map(e=>{
 const pos='left:'+e.x/W*100+'%;top:'+e.y/H*100+'%;width:'+e.w/W*100+'%;height:'+e.h/H*100+'%;';
 if(e.type==='image')return '<img class="scene-object" draggable="false" src="'+escape(e.image.url)+'" alt="" style="'+pos+'object-fit:cover"/>';
 if(e.type==='line'){const x2=e.w,y2=e.h;return '<svg class="scene-connector" style="left:'+Math.min(e.x,e.x+x2)/W*100+'%;top:'+Math.min(e.y,e.y+y2)/H*100+'%;width:'+Math.max(Math.abs(x2),1)/W*100+'%;height:'+Math.max(Math.abs(y2),1)/H*100+'%" viewBox="0 0 '+Math.max(Math.abs(x2),1)+' '+Math.max(Math.abs(y2),1)+'" preserveAspectRatio="none"><line x1="'+(x2<0?Math.abs(x2):0)+'" y1="'+(y2<0?Math.abs(y2):0)+'" x2="'+(x2<0?0:Math.abs(x2))+'" y2="'+(y2<0?0:Math.abs(y2))+'" stroke="'+e.color+'" stroke-width="1.4" vector-effect="non-scaling-stroke"/></svg>';}
 if(e.type==='rect')return '<div class="scene-object" style="'+pos+'background:'+e.color+'"></div>';
 const runs=Design.runs(e.text,e.marks).map(r=>r.tone?'<span style="color:var(--scene-'+(r.tone==='secondary'?'accent2':'accent')+')">'+escape(r.text)+'</span>':escape(r.text)).join('');
 return '<div class="scene-object scene-text" '+(e.field?'data-field="'+escape(e.field)+'" contenteditable="false"':'')+' data-prefix="'+escape(e.prefix||'')+'" data-role="'+escape(e.role)+'" dir="'+(e.rtl?'rtl':'ltr')+'" style="'+pos+'font-size:'+e.size/12.8+'cqw;font-family:'+escape(e.font)+';color:'+e.color+';font-weight:'+(e.bold?700:400)+';text-align:'+(e.align==='ctr'?'center':e.align==='r'?'right':'left')+'">'+runs+'</div>';
 }).join('')+'</div>';
}
const prompt='Create a complete PowerPoint presentation. Act as a presentation designer and subject specialist. Plan a clear story, then choose a useful visual structure for every slide. Return ONLY valid JSON shaped as {\"title\":\"...\",\"subtitle\":\"...\",\"theme\":\"science\",\"slides\":[{\"layout\":\"cover\",\"title\":\"...\"}]}. Each slide supports: layout (cover, cards, split, stack, columns, image, compare, diagram, timeline, process, chart, stat, quote, closing), title, eyebrow, subtitle, body, bullets, titleHighlight, highlights, imageQuery, leftTitle/leftBullets/rightTitle/rightBullets, stat, quote/attribution, diagram:{kind:"hub|flow",center:"...",nodes:[{label:"...",detail:"..."}]}, milestones:[{label:"date or step",detail:"..."}], chart:{unit:"...",source:"...",items:[{label:"...",value:0}]}. Set the visual design yourself. For every slide return a design object with surface (base or tint), emphasis (primary or secondary), and headline (serif or sans). On the cover also set design.cover to left, right, center, or band. Cards group distinct ideas, split pairs a dominant headline with evidence, stack reads in order, and columns present parallel ideas. Use only the fields that suit that slide. Build the narrative around a specific question, finding, or decision. Vary the information itself: explain a mechanism with labelled parts, contrast concrete examples, or show a sequence with a clear outcome. Write each title as a takeaway when possible. Avoid generic titles such as Introduction or Key Takeaways unless explicitly requested. A deck is a narrative, not a stack of bullet lists: use at least 3 appropriate layout types for decks of 5 or more slides and never repeat an interior layout consecutively. Prefer a relationship diagram for mechanisms or concentrations of influence, a timeline for real dated developments, a comparison for meaningful alternatives, and a chart only for supplied or sourced numeric data. Do not fabricate numbers, quotations, citations, dates, or percentages for visual effect. Never turn qualitative claims into numeric charts. Keep each slide to one idea: title under 9 words, at most 4 short supporting points, body one sentence maximum. Do not repeat the same sentence in subtitle, body, and bullets. Label diagram nodes in 1-4 words with a short explanation. Use 3-4 nodes maximum. Give cover and at most one image slide a literal 2-5 word imageQuery suitable for finding relevant stock photography. Do not request generic AI art. Choose one coherent theme: heritage for history, science for science/AI, forest for environment, corporate for business, editorial for humanities, creative for art, ocean for health. Use exact text in titleHighlight and highlights with accent/secondary tones. Match exactly the requested slide count, including cover and ending. Do not add empty or filler slides. All content must be accurate, specific, readable, and useful to its intended audience. Avoid template filler, excessive labels, giant paragraphs, and raw Markdown. The website renders the visual design. Never return HTML.';
if(typeof document!=='undefined'){
 const labels=()=>{const ar=document.documentElement.lang==='ar',count=document.getElementById('designCount'),restyle=document.getElementById('remixDesign');if(count)count.textContent=ar?'تصميم يتكيّف مع المحتوى':'Adaptive slide design';if(restyle)restyle.textContent=ar?'تغيير الأسلوب':'Restyle deck';};
 new MutationObserver(labels).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',labels);else labels();
}
return {compose,html,normalize,choose,prompt,scenePrompt,image,designSeed};
});
