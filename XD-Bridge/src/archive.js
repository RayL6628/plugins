// Read only selected members. No full-file allocation or network access.
async function openXD(file) {
  const text = new TextDecoder('utf-8');
  async function view(offset, len) {
    if (offset < 0 || len < 0 || offset + len > file.size) throw Error('XD 文件不完整');
    return new DataView(await file.slice(offset, offset + len).arrayBuffer());
  }
  const length = Math.min(file.size, 65557), tail = await view(file.size-length, length);
  let end = length - 22;
  while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 ||
      end + 22 + tail.getUint16(end + 20, true) !== length)) end--;
  if (end < 0) throw Error('请从 Adobe XD 另存为本地 .xd 文件，再重新选择。');
  const count = tail.getUint16(end+10, true), start = tail.getUint32(end+16, true), size = tail.getUint32(end+12, true);
  if (count === 65535 || start === 0xffffffff || size > 33554432) throw Error('暂不支持 ZIP64 或超大型文件目录。');
  const dir = await view(start, size), files = new Map();
  for (let i = 0, at = 0; i < count; i++) {
    if (dir.getUint32(at,true)!==0x02014b50) throw Error('XD 文件目录损坏。');
    const fn = dir.getUint16(at+28,true);
    const name = text.decode(new Uint8Array(dir.buffer, at+46, fn)).replace(/\\/g,'/');
    files.set(name,{pos:dir.getUint32(at+42,true), method:dir.getUint16(at+10,true),
      size:dir.getUint32(at+24,true), compressed:dir.getUint32(at+20,true)});
    at += 46 + fn + dir.getUint16(at+30,true) + dir.getUint16(at+32,true);
  }
  async function blob(name) {
    const entry = files.get(name);
    if (!entry) throw Error('找不到 XD 资源 ' + name);
    const h = await view(entry.pos,30);
    if(h.getUint32(0,true)!==0x04034b50 || (h.getUint16(6,true)&1)) throw Error('无法打开损坏或加密的资源。');
    const pos=entry.pos + 30 + h.getUint16(26,true) + h.getUint16(28,true);
    if (entry.size>400*1024*1024 || pos+entry.compressed>file.size) throw Error('单个资源过大或不完整。');
    const src = file.slice(pos, pos+entry.compressed);
    if (entry.method===0 && src.size===entry.size) return src;
    if (entry.method!==8) throw Error('无法读取此 XD 文件的压缩方式。');
    const reader=src.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const chunks=[];let sum=0;
    while(true){
      const part=await reader.read(); if(part.done)break;
      sum+=part.value.byteLength;
      if (sum>entry.size) {await reader.cancel();throw Error('XD 资源大小异常。');}
      chunks.push(part.value);
    }
    if (sum!==entry.size) throw Error('XD 资源内容不完整。');
    return new Blob(chunks);
  }
  async function json(name) {return JSON.parse(await (await blob(name)).text())}
  const resName = 'resources/graphics/graphicContent.agc';
  const doc = files.has(resName) ? await json(resName) : {};
  const rects=doc.artboards||{}, resources = doc.resources||{};
  const boards=[], paste=[];
  for(const name of files.keys()){
    if (!/^artwork\/[^/]+\/graphics\/graphicContent\.agc$/.test(name)) continue;
    const sheet=await json(name);
    for (const obj of sheet.children||[]) {
      if(obj.type==='artboard'){
        const rect=rects[obj.id] || (sheet.artboards||{})[obj.id] || obj.artboard;
        if(!rect || !rect.width || !rect.height) throw Error('缺少画板尺寸 ' + (obj.name||obj.id));
        boards.push({rect,src:obj});
      }else paste.push(obj);
    }
  }
  if(!boards.length&&!paste.length) throw Error('未找到画板或图层。请确认文件是本地 Adobe XD 文档。');
  boards.sort((a,b)=>a.rect.y-b.rect.y || a.rect.x-b.rect.x);
  return {file,boards,paste,resources,blob,files};
}
function scanXD(boards,paste,resources){
  const ids=new Set(), fonts=new Set();
  let layers=0, texts=0, masks=0, images=0, empty=0, shapes=0,groups=0;
  function visit(n) {
    layers++;
    const ux = n.meta?.ux || {}, style = n.style||{};
    if (n.type==='text') {
      texts++;
      if(!n.text?.rawText)empty++;
      if(style.font?.family)fonts.add(style.font.family);
    }
    if (n.type==='shape')shapes++;
    if (n.type==='group')groups++;
    for(const paint of [style.fill,style.stroke]){
      const pat=paint?.pattern;
      if (pat) {
        images++;
        const key = pat.meta?.ux?.uid || pat.uid || pat.ref || pat.href?.match(/resources\/([\w.-]+)$/)?.[1];
        if (key)ids.add(key);
      }
    }
    const clip=ux.clipPathResources || resources?.clipPaths?.[style.clipPath?.ref];
    if(clip?.children?.length){masks++;clip.children.forEach(visit)}
    for(const child of n[n.type]?.children || n.children || []) visit(child);
  }
  boards.forEach(b=>visit(b.src)); paste.forEach(visit);
  return {boards:boards.length,layers,texts,empty,images,masks,shapes,groups,ids:[...ids],fonts:[...fonts]};
}
// Preserve original bytes for supported images. Resize only when Figma's limit is exceeded.
async function imageXD(blob) {
  const head=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  const native=(head[0]===137&&head[1]===80)||(head[0]===255&&head[1]===216)||(head[0]===71&&head[1]===73);
  let bitmap=await createImageBitmap(blob);
  try {
    let {width,height}=bitmap;
    const ratio=Math.min(1,4096/Math.max(width,height)), resized=ratio<1;
    if(resized || !native){
      const cv=document.createElement('canvas');
      cv.width=Math.max(1,Math.round(width*ratio)); cv.height=Math.max(1,Math.round(height*ratio));
      const c=cv.getContext('2d'); c.imageSmoothingEnabled=true;c.imageSmoothingQuality='high';
      c.drawImage(bitmap,0,0,cv.width,cv.height);
      blob=await new Promise(resolve=>cv.toBlob(resolve,'image/png'));
      cv.width=cv.height=1;
      if(!blob)throw Error('图片转码失败');
    }
    return {bytes:new Uint8Array(await blob.arrayBuffer()),width,height,resized};
  } finally {bitmap.close()}
}
