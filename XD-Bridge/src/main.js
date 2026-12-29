// XD Bridge. Runs only on the active Design page. Source data stays in the UI iframe.
figma.showUI(__html__, {width:420, height:462, themeColors:true});
const bridgeSend = data => figma.ui.postMessage(data);
let bridgeJob=null, bridgeResult=null;
function bridgeReset() {
  const c=bridgeJob;
  if (!c) return;
  bridgeJob=null;
  for(const item of c.created.reverse()) {try {if(!item.removed)item.remove()} catch(e){}}
  for(const s of c.createdStyles) {try{s.remove()}catch(e){}}
}
function bridgeContext() {
  const warnings=[];
  return {page:figma.currentPage, warnings, created:[], createdStyles:[], roots:[], images:Object.create(null),
    warn(t){if(warnings.indexOf(String(t))<0)warnings.push(String(t))},paintCount:0,typeCount:0, resized:0,
    expect:[], pos:[], substitutions:[], stage:'初始化'};
}
function bridgeRGB(color) {
  const c=color.value||color;
  function channel(k){return Math.max(0,Math.min(1,(c[k]||0)/255))}
  return {r:channel('r'),g:channel('g'),b:channel('b')};
}
async function bridgeStyles(ctx) {
  const lib=(ctx.resources.meta||{}).ux||{};
  const elements=(lib.documentLibrary||{}).elements||[];
  const priorPaint=await figma.getLocalPaintStylesAsync(), priorText=await figma.getLocalTextStylesAsync();
  const seen=new Set();
  const stylePrefix='XD / '+ctx.title+' / ';
  function swatch(name,c){
    if(!c || !c.value || typeof c.value.r!=='number')return;
    const rgb=bridgeRGB(c), alpha=c.alpha==null?1:c.alpha;
    const key=JSON.stringify([rgb,alpha]);
    if(seen.has(key))return;
    seen.add(key);
    const label=stylePrefix+name;
    if(!priorPaint.some(s=>s.name===label&&s.paints.length===1&&s.paints[0].type==='SOLID'&&
       ['r','g','b'].every(k=>Math.abs(s.paints[0].color[k]-rgb[k])<0.001)&&Math.abs(s.paints[0].opacity-alpha)<0.001)){
      const s=figma.createPaintStyle(); ctx.createdStyles.push(s);
      s.name=label;s.paints=[{type:'SOLID',color:rgb,opacity:alpha}];
    }
    ctx.paintCount++;
  }
  for(const item of elements){
    const rep=(item.representations||[]).find(r=>r.relationship==='primary')||(item.representations||[])[0];
    if(!rep||!rep.content)continue;
    const d=rep.content;
    if(d.fontFamily && d.fontSize){
      const f=await resolveXdFont(ctx,d.fontFamily,d.fontStyle,d.postscriptName);
      const label=stylePrefix+(item.name||d.fontFamily);
      const key=JSON.stringify(d);
      if(!priorText.some(s=>s.name===label&&s.getPluginData('styleSpec')===key)){
        const s=figma.createTextStyle();ctx.createdStyles.push(s);
        s.name=label; s.fontName=f;s.fontSize=d.fontSize;
        s.lineHeight=d.lineSpacing>0?{unit:'PIXELS',value:d.lineSpacing}:{unit:'AUTO'};
        s.letterSpacing={unit:'PERCENT',value:(d.charSpacing||0)/10};
        s.paragraphSpacing=Math.max(0,d.paragraphSpacing||0);
        s.textCase=xdTextCase(d.textTransform||'none');
        s.textDecoration=d.underline?'UNDERLINE':d.strikethrough?'STRIKETHROUGH':'NONE';
        s.setPluginData('styleSpec',key);
      }
      ctx.typeCount++;
    } else if(d.mode==='RGB')swatch(item.name,d);
  }
  for (const c of lib.colorSwatches||[]) {
    const v=c.value||{};
    swatch('#'+[v.r,v.g,v.b].map(x=>('0'+Math.round(x).toString(16)).slice(-2)).join('').toUpperCase(),c);
  }
}
function bridgePlace(node,t,x,y,dx,dy,ctx){
  const a=t.a==null?1:t.a,b=t.b||0,c=t.c||0,d=t.d==null?1:t.d;
  const px=(t.tx||0)+dx+a*x+c*y, py=(t.ty||0)+dy+b*x+d*y;
  const sx=Math.sqrt(a*a+b*b)||1,sy=Math.sqrt(c*c+d*d)||1;
  if(Math.abs(1-sx)>0.0001||Math.abs(1-sy)>0.0001){
    if(Math.abs(sx-sy)<0.0001&&node.rescale)node.rescale(sx);
    else if(node.resize)node.resize(Math.max(.01,node.width*sx),node.height===0?0:Math.max(.01,node.height*sy));
    if(Math.abs(a*c+b*d)>.001)ctx.warn('斜切变换需要复核 · '+node.name);
  }
  node.relativeTransform=[[a/sx,c/sy,px],[b/sx,d/sy,py]];
}
function bridgeFlags(node,s,ctx) {
  const ux=(s.meta||{}).ux||{};
  if(s.name)node.name=s.name;
  node.visible=s.visible!==false && !ux.hidden;
  node.locked=!!(s.locked||ux.locked);
  if(s.id)node.setPluginData('xdId',String(s.id));
  ctx.expect.push({node,src:s});
}
async function bridgeNode(s,parent,ctx,board,extra) {
  const ux=(s.meta||{}).ux||{};
  let t=s.transform||{},dx=0,dy=0;
  if(board){
    // Some writers retain a stale localTransform after moving an object.
    if(typeof t.tx==='number'&&typeof t.ty==='number'){
      dx=-(board.x||0);dy=-(board.y||0);
      if(ux.localTransform && (Math.abs(t.tx+dx-ux.localTransform.tx)>.1 || Math.abs(t.ty+dy-ux.localTransform.ty)>.1))
        ctx.warn('画板内有不一致的坐标，已采用文档坐标 · '+ctx.boardName);
    } else if(ux.localTransform) t=ux.localTransform;
  }else if(extra){dx=extra.x;dy=extra.y}
  const children=(s[s.type]||{}).children||s.children;
  let node,x=0,y=0;
  if(Array.isArray(children)){
    const layerSet=[], maskLayers=[];
    const clip=ux.clipPathResources || (ctx.resources.clipPaths||{})[((s.style||{}).clipPath||{}).ref];
    if(clip && clip.children){
      for(const m of clip.children){
        const mn=await bridgeNode(m,parent,ctx);
        if(!mn)continue;
        if('fills' in mn && !mn.fills.length)mn.fills=[{type:'SOLID',color:{r:1,g:1,b:1}}];
        maskLayers.push(mn);
      }
      if(maskLayers.length) {
        const m=maskLayers.length===1?maskLayers[0]:figma.group(maskLayers,parent);
        m.isMask=true;m.maskType='VECTOR';layerSet.push(m);
      }
    }
    for (const child of children){
      const n=await bridgeNode(child,parent,ctx);
      if(n)layerSet.push(n);
    }
    if(layerSet.length) {
      // Children are expressed in XD group space. Grouping preserves the local origin.
      node=figma.group(layerSet,parent); x=node.x;y=node.y;
    } else {
      node=figma.createFrame(); parent.appendChild(node); node.resize(1,1);node.fills=[];node.clipsContent=false;
    }
    ctx.created.push(node);
    if(ux.repeatGrid)node.setPluginData('xdRepeatGrid',JSON.stringify(ux.repeatGrid));
    if(s.type!=='group')ctx.warn('已展开为可编辑组 · '+(s.name||s.type));
  }else {
    ctx.stage=(ctx.boardName||'画板外')+' › '+String(s.name||s.type).slice(0,55);
    let item;
    if(s.type==='text') item=await xdText(s,ctx);
    else if(s.shape || s.type==='shape')item=xdShape(s,ctx);
    else {ctx.warn('未支持的图层 · '+s.type+' '+(s.name||''));return null}
    if(!item || !item.node){ctx.warn('无法创建 · '+(s.name||s.type));return null}
    node=item.node; x=item.x||0; y=item.y||0;
    ctx.created.push(node); parent.appendChild(node);
  }
  try{applyPaint(node,s,ctx,{x,y,w:node.width,h:node.height})}
  catch(e){ctx.warn('样式 · '+(s.name||s.type)+' · '+e.message)}
  bridgePlace(node,t,x,y,dx,dy,ctx);
  bridgeFlags(node,s,ctx);
  return node;
}
function bridgeAudit(ctx,stats){
  const counts={boards:0,layers:0,texts:0,empty:0,masks:0,images:0,hidden:0,locked:0,gradients:0,strokes:0,groups:0};
  let textErrors=0, fontErrors=0, flagErrors=0, boardErrors=0;
  for(const pair of ctx.expect){
    const n=pair.node,s=pair.src;
    if(n.removed)continue;
    counts.layers++;
    if(s.type==='artboard')counts.boards++;
    if(n.type==='GROUP')counts.groups++;
    if(n.type==='TEXT'){
      counts.texts++;if(!n.characters)counts.empty++;
      if(n.hasMissingFont)fontErrors++;
      const tidy=v=>String(v||'').replace(/\r\n?/g,'\n').replace(/\u2028/g,'\n');
      if(tidy(n.characters)!==tidy((s.text||{}).rawText))textErrors++;
    }
    if(n.visible===false)counts.hidden++;
    if(n.locked)counts.locked++;
    if((s.visible!==false&&!((s.meta||{}).ux||{}).hidden)!==n.visible)flagErrors++;
    if(n.isMask)counts.masks++;
    if(Array.isArray(n.fills)){
      if(n.fills.some(p=>p.type==='IMAGE'&&p.imageHash))counts.images++;
      if(n.fills.some(p=>p.type.indexOf('GRADIENT')===0))counts.gradients++;
    }
    if(Array.isArray(n.strokes)&&n.strokes.length)counts.strokes++;
  }
  for(const b of ctx.pos){
    if(Math.abs(b.node.width-b.w)>.01||Math.abs(b.node.height-b.h)>.01||Math.abs(b.node.x-b.x)>.01||Math.abs(b.node.y-b.y)>.01)boardErrors++;
  }
  const labels={boards:'画板',layers:'含画板与蒙版的总层数',texts:'文字',empty:'空文字',masks:'蒙版',images:'图片填充'};
  for(const k of Object.keys(labels))if(stats[k]!==counts[k])ctx.warn(labels[k]+'数量差异 · 源 '+stats[k]+' / 导入 '+counts[k]);
  if(textErrors)ctx.warn('文字内容差异 · '+textErrors);
  if(fontErrors)ctx.warn('缺少字体 · '+fontErrors);
  if(flagErrors)ctx.warn('可见性差异 · '+flagErrors);
  if(boardErrors)ctx.warn('画板大小或位置差异 · '+boardErrors);
  return {counts,textErrors,fontErrors,boardErrors};
}
async function bridgeBuild(ctx,msg){
  if(ctx.page.id!==figma.currentPage.id)throw Error('已切换页面，请重新导入。');
  const boards=msg.boards, paste=msg.paste;
  ctx.resources=msg.resources||{}; ctx.title=msg.title;
  const offset={x:0,y:0};
  const prev=ctx.page.children;
  if(prev.length){
    const right=prev.reduce((r,n)=>Math.max(r,n.x+n.width),-Infinity);
    const left=boards.map(b=>b.rect.x||0).concat(paste.map(p=>(p.transform||{}).tx||0));
    offset.x=Math.round(right+240-Math.min.apply(null,left));
  }
  bridgeSend({type:'progress',note:'正在匹配字体',done:0});
  await initText(ctx);
  if(msg.styles){
    ctx.stage='本地样式';
    try{await bridgeStyles(ctx)}catch(e){ctx.warn('样式库 · '+e.message)}
  }
  for(let index=0;index<boards.length;index++){
    if(ctx.page.id!==figma.currentPage.id)throw Error('导入期间页面被切换。');
    const b=boards[index],r=b.rect,s=b.src;
    ctx.stage=ctx.boardName=r.name||s.name||('Artboard '+(index+1));
    bridgeSend({type:'progress',note:ctx.boardName,done:index/boards.length});
    const f=figma.createFrame();ctx.created.push(f);ctx.roots.push(f);
    f.name=ctx.boardName;f.resize(r.width,r.height);f.x=(r.x||0)+offset.x;f.y=(r.y||0)+offset.y;
    f.clipsContent=true;
    ctx.pos.push({node:f,x:(r.x||0)+offset.x,y:(r.y||0)+offset.y,w:r.width,h:r.height});
    applyPaint(f,s,ctx,{x:0,y:0,w:r.width,h:r.height});
    bridgeFlags(f,s,ctx); f.name=ctx.boardName;
    for(const child of s.artboard.children||[])await bridgeNode(child,f,ctx,r);
  }
  ctx.boardName='画板外';
  for (const s of paste) {
    const n=await bridgeNode(s,ctx.page,ctx,null,offset);
    if(n)ctx.roots.push(n);
  }
  if(!ctx.roots.length)throw Error('没有找到可导入的内容。');
  ctx.stage='核对图层';
  const audit=bridgeAudit(ctx,msg.stats);
  const main=ctx.pos.length?ctx.pos.map(p=>p.node):ctx.roots;
  figma.currentPage.selection=[];
  figma.viewport.scrollAndZoomIntoView(main);
  figma.commitUndo();
  bridgeResult={main,roots:ctx.roots};
  bridgeJob=null;
  bridgeSend({type:'done',audit,warnings:ctx.warnings,colors:ctx.paintCount,typos:ctx.typeCount,
    resized:ctx.resized, names:main.map(n=>n.name),page:ctx.page.name});
}
figma.ui.onmessage=async m=>{
  try{
    if(m.type==='close'){figma.closePlugin();return}
    if(m.type==='reviewSize'){figma.ui.resize(m.large?784:420,m.large?644:462);return}
    if(m.type==='compare'){
      const frames=figma.currentPage.children.filter(n=>n.type==='FRAME' && n.getPluginData('xdId') && n.name===m.name);
      const selected=frames.filter(n=>figma.currentPage.selection.some(s=>s.id===n.id));
      const matches=selected.length?selected:frames;
      if(matches.length!==1){
        bridgeSend({type:'render',error:matches.length?'请选中唯一的同名画板':'无同名导入画板'});return;
      }
      const frame=matches[0];
      if(Math.abs(frame.width-m.w)>.51||Math.abs(frame.height-m.h)>.51){
        bridgeSend({type:'render',error:'与原尺寸不一致，请用 1× PNG'});return;
      }
      try{
        const bytes=await frame.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}});
        bridgeSend({type:'render',bytes,id:frame.id});
      }catch(e){bridgeSend({type:'render',error:e.message})}
      return;
    }
    if(m.type==='focus' && bridgeResult){
      const chosen=m.index<0?bridgeResult.main:[bridgeResult.main[m.index]];
      const alive=chosen.filter(n=>n&&!n.removed);
      if(alive.length)figma.viewport.scrollAndZoomIntoView(alive);
      return;
    }
    if(m.type==='begin'){
      if(bridgeJob)throw Error('正在导入');
      bridgeJob=bridgeContext(); bridgeSend({type:'ack'});return;
    }
    if(m.type==='abort'){bridgeReset();return}
    const ctx=bridgeJob;
    if(!ctx)return;
    if(m.type==='image'){
      ctx.stage='图片 '+m.id;
      try{
        const image=figma.createImage(m.bytes);
        ctx.images[m.id]={hash:image.hash,width:m.width,height:m.height};
        if(m.resized)ctx.resized++;
      }catch(e){ctx.warn('图片格式无法加载 · '+m.id)}
      bridgeSend({type:'ack'});
    } else if(m.type==='build') await bridgeBuild(ctx,m);
  } catch(e) {
    const stage=bridgeJob?bridgeJob.stage:'';
    bridgeReset();
    bridgeSend({type:'error',message:stage+' · '+String(e.message||e)});
  }
};
bridgeSend({type:'ready',page:figma.currentPage.name,occupied:figma.currentPage.children.length,
  hasImports:figma.currentPage.children.some(n=>n.type==='FRAME'&&n.getPluginData('xdId'))});
