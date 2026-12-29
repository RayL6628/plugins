// Compare one pair at a time. No reference image is inserted into the document.
let renderReply=null;
function compactView(img){
  const scale=Math.min(710/img.width,666/img.height,1);
  const cv=document.createElement('canvas');
  cv.width=Math.max(1,Math.round(img.width*scale));cv.height=Math.max(1,Math.round(img.height*scale));
  const g=cv.getContext('2d');g.imageSmoothingQuality='high';g.drawImage(img,0,0,cv.width,cv.height);
  return cv;
}
function measurePair(a,b){
  const w=a.width,h=a.height;
  if(w!==b.width || h!==b.height)throw Error('渲染尺寸不一致');
  // Compare on white to give transparent pixels a consistent background.
  const cv=document.createElement('canvas');cv.width=w;cv.height=Math.min(256,h);
  const g=cv.getContext('2d',{willReadFrequently:true});
  function strip(image,y,count){
    g.fillStyle='#fff';g.fillRect(0,0,w,count);g.drawImage(image,0,-y);
    return g.getImageData(0,0,w,count).data;
  }
  let sum=0,large=0;
  for(let y=0;y<h;y+=cv.height){
    const count=Math.min(cv.height,h-y),x=strip(a,y,count),z=strip(b,y,count);
    for(let i=0;i<x.length;i+=4){
      const d=Math.abs(x[i]-z[i])+Math.abs(x[i+1]-z[i+1])+Math.abs(x[i+2]-z[i+2]);
      sum+=d;if(d>120)large++;
    }
  }
  return {mean:sum/(w*h*3),large:100*large/(w*h),left:compactView(a),right:compactView(b),w,h};
}
function showPair(row,button){
  for(const b of $('detailsList').children)b.classList.toggle('active',b===button);
  $('refName').textContent='XD · '+row.name;
  $('renderName').textContent=row.error||('Figma · '+row.w+' × '+row.h);
  for(const [id,cv] of [['refView',row.left],['renderView',row.right]]){
    const node=$(id);node.width=cv?.width||1;node.height=cv?.height||1;
    if(cv)node.getContext('2d').drawImage(cv,0,0);
  }
}
async function compareFile(file){
  const name=file.name.replace(/\.png$/i,'');
  let a,b;
  try{
    a=await createImageBitmap(file);
    if(a.width*a.height>50000000)throw Error('单张图片超过 5000 万像素');
    const msg=await new Promise(resolve=>{
      renderReply=resolve;send({type:'compare',name,w:a.width,h:a.height});
    });
    if(msg.error)throw Error(msg.error);
    b=await createImageBitmap(new Blob([msg.bytes],{type:'image/png'}));
    return {name,...measurePair(a,b)};
  }catch(e){return {name,error:e.message||String(e)}}
  finally{a?.close();b?.close()}
}
$('compareNow').onclick=()=>$('refs').click();
$('compareBack').onclick=()=>{
  $('detailsList').replaceChildren();
  $('refView').width=$('renderView').width=1;
  send({type:'reviewSize',large:false});show('start');
};
$('refs').onchange=async e=>{
  const files=Array.from(e.target.files).filter(f=>/\.png$/i.test(f.name));
  e.target.value='';
  if(!files.length)return;
  const list=[];
  for(const file of files){
    progress('正在核对原尺寸画板',(list.length+1)+' / '+files.length+' · '+file.name,list.length/files.length);
    list.push(await compareFile(file));
  }
  const good=list.filter(row=>!row.error);
  $('compareSummary').textContent='已核对 '+good.length+' / '+files.length+' 个画板';
  $('detailsList').replaceChildren();
  list.sort((a,b)=>(b.mean??-1)-(a.mean??-1));
  list.forEach((row,i)=>{
    const btn=document.createElement('button'),title=document.createElement('b'),report=document.createElement('span');
    title.textContent=row.name;report.textContent=row.error||('平均差 '+row.mean.toFixed(3)+' · 差值超过 40 的像素占 '+row.large.toFixed(2)+'%');
    btn.append(title,report);btn.onclick=()=>showPair(row,btn);$('detailsList').append(btn);
    if(!i)showPair(row,btn);
  });
  send({type:'reviewSize',large:true});show('compareResults');
};
