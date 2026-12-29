// Native editable XD text. All mutable state belongs to this import, never to the file.
function xdFontKey(value) {
  return String(value || '').toLowerCase().replace(/[\s_\-.,]+/g, '')
    .replace(/demibold/g, 'semibold').replace(/extrabld/g, 'extrabold')
    .replace(/oblique/g, 'italic').replace(/regularitalic/g, 'italic');
}

function xdTextCase(value) {
  switch (xdFontKey(value)) {
    case 'uppercase': case 'upper': return 'UPPER';
    case 'lowercase': case 'lower': return 'LOWER';
    case 'capitalize': case 'titlecase': return 'TITLE';
    case 'smallcaps': return 'SMALL_CAPS';
    default: return 'ORIGINAL';
  }
}

async function initText(ctx) {
  if (ctx.xdFonts) return;
  const faces = await figma.listAvailableFontsAsync();
  ctx.xdFonts = {
    all: faces.map(f => ({face: f.fontName, family: xdFontKey(f.fontName.family), style: xdFontKey(f.fontName.style)})),
    used: new Map(), metrics: new Map()
  };
}

function xdFaceWeight(style) {
  if (/black|heavy/.test(style)) return 900;
  if (/extrabold|ultrabold/.test(style)) return 800;
  if (/semibold|demi/.test(style)) return 600;
  if (/bold/.test(style)) return 700;
  if (/medium/.test(style)) return 500;
  if (/extralight|ultralight/.test(style)) return 200;
  if (/light/.test(style)) return 300;
  if (/thin|hairline/.test(style)) return 100;
  return 400;
}

async function resolveXdFont(ctx, family, style, postscriptName) {
  if (!ctx.xdFonts) await initText(ctx);
  const db = ctx.xdFonts;
  family = family || 'Inter';
  style = style || 'Regular';
  const fam = xdFontKey(family), weight = xdFontKey(style), ps = xdFontKey(postscriptName);
  const key = fam + '/' + weight + '/' + ps;
  if (db.used.has(key)) return db.used.get(key);
  const candidates = [];
  function add(face, score) { candidates.push({ face, score }); }
  // Some Windows installations expose the old OpenType name IDs 1/2,
  // where four distinct family variants are all called "Bold".
  const legacy = fam === 'proximanova' ? {
    regular:'rgregular', bold:'rgbold', semibold:'ltbold',
    extrabold:'thbold', light:'ltregular', thin:'thregular', black:'blregular'
  }[weight] : '';
  // XD may record both a legacy family name and a typographic family name.
  // Prefer exact matches, then aliases/embedded weights, then the nearest style.
  for (const item of db.all) {
    const fullName = item.family + item.style;
    if (item.family === fam && item.style === weight) add(item.face, 0);
    else if ((ps && (fullName === ps || (item.style === 'regular' && item.family === ps))) ||
             (legacy && fullName === fam + legacy) ||
             (item.style === 'regular' && item.family === fam + weight)) add(item.face, 1);
    else if (item.family === fam) {
      const italicPenalty = /italic/.test(item.style) === /italic/.test(weight) ? 0 : 800;
      add(item.face, 10 + italicPenalty + Math.abs(xdFaceWeight(item.style) - xdFaceWeight(weight)));
    }
  }
  // Even if the font list is stale, the editor can sometimes load the exact face.
  if (!candidates.some(c => c.score === 0)) add({family, style}, 2);
  if (/helvetica|arial/.test(fam)) add({family:'Arial',style:/bold/.test(weight) ? 'Bold' : 'Regular'}, 2000);
  if (/yahei|pingfang|heiti|sourcehansans|notosans(cjk|sc)|黑体|雅黑/.test(fam))
    add({family:'Noto Sans SC',style:xdFaceWeight(weight) >= 600 ? 'Bold' : 'Regular'}, 2000);
  add({family:'Inter',style:xdFaceWeight(weight) >= 600 ? 'Bold' : 'Regular'}, 2100);
  add({family:'Inter',style:'Regular'}, 2200);
  candidates.sort((a,b) => a.score - b.score);
  for (const c of candidates) {
    try { await figma.loadFontAsync(c.face); } catch (_) { continue; }
    if (c.score > 2) ctx.warn('字体替换：' + family + ' ' + style + ' → ' + c.face.family + ' ' + c.face.style);
    db.used.set(key, c.face);
    return c.face;
  }
  throw new Error('无法加载字体 ' + family + ' ' + style);
}

function xdTextPaint(fill) {
  if (!fill) return null;
  if (fill.type === 'none') return [];
  const color = fill.color || fill;
  let c = color.value, alpha = color.alpha == null ? 1 : color.alpha;
  if (typeof c === 'number') {
    // Ranged fills are packed AARRGGBB integers.
    alpha = (c >>> 24) / 255;
    c = {r:(c >>> 16) & 255, g:(c >>> 8) & 255, b:c & 255};
  }
  if (!c || c.r == null || c.g == null || c.b == null) return null;
  const channel = v => Math.max(0, Math.min(1, v / 255));
  return [{type:'SOLID', color:{r:channel(c.r),g:channel(c.g),b:channel(c.b)},opacity:Math.max(0,Math.min(1,alpha))}];
}

// XD stores the first baseline, Figma positions the line box by its top.
// Measure the flat bottom of a capital H on a temporary, standalone probe.
// This works even when line height is much smaller/larger than the font size.
// No part of the source text is ever converted to paths.
function xdBaseline(ctx, face, size, lineHeight) {
  const cache = ctx.xdFonts.metrics;
  const key = [face.family,face.style,size,lineHeight].join('|');
  if (cache.has(key)) return cache.get(key);
  let probe, outline;
  let result = (lineHeight || size) / 2 + size * 0.29;
  try {
    probe = figma.createText();
    probe.fontName = face;
    probe.fontSize = size;
    probe.lineHeight = lineHeight ? {unit:'PIXELS',value:lineHeight} : {unit:'AUTO'};
    probe.characters = 'H';
    probe.x = 0;
    probe.y = 0;
    const natural = probe.height;
    outline = figma.flatten([probe]);
    const bottom = outline.y + outline.height;
    if (isFinite(bottom) && bottom > 0 && Math.abs(bottom - natural/2) < size * 0.65)
      result = bottom;
  } catch (_) {
    // Hosts without the outline API can still create live text using em metrics.
  } finally {
    if (outline && !outline.removed) outline.remove();
    if (probe && !probe.removed) probe.remove();
  }
  cache.set(key, result);
  return result;
}

function xdTextRanges(src, text, raw) {
  const style = src.style || {}, font = style.font || {}, attrs = style.textAttributes || {};
  const ux = (src.meta && src.meta.ux) || {};
  const ranges = ux.rangedStyles && ux.rangedStyles.length ? ux.rangedStyles : [{}];
  const lines = [], spans = [];
  for (const paragraph of text.paragraphs || []) {
    for (const line of paragraph.lines || []) {
      if (!line || !line.length) continue;
      lines.push(line[0]);
      for (const span of line) {
        if (span.style && span.to > span.from && span.from >= 0 && span.to <= raw.length)
          spans.push(span);
      }
    }
  }
  const runs = [];
  let start = 0;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    // XD keeps stale lengths after edits, particularly on single-style layers.
    const end = i === ranges.length - 1 ? raw.length : Math.min(raw.length, start + Math.max(0, r.length || 0));
    if (end > start || !raw.length && !i) runs.push({
      start, end, family:r.fontFamily || font.family, style:r.fontStyle || font.style,
      ps:r.postscriptName || font.postscriptName, size:r.fontSize || font.size || 12,
      fill:xdTextPaint(ranges.length === 1 && style.fill ? style.fill : r.fill) || xdTextPaint(style.fill) || xdTextPaint(r.fill),
      casing:xdTextCase(r.textTransform || attrs.textTransform),
      spacing:(r.charSpacing != null ? r.charSpacing : attrs.charSpacing || 0) / 10,
      decoration:r.underline || attrs.underline ? 'UNDERLINE' : r.strikethrough || attrs.strikethrough ? 'STRIKETHROUGH' : 'NONE',
      url:r.hyperlinkUrl || ''
    });
    start = end;
  }
  // XD can use a substitute glyph font only for a span. Preserve the recorded
  // face rather than resolving the missing family from the parent paragraph.
  const pieces = [];
  for (const run of runs) {
    let from = run.start;
    for (const span of spans) {
      const a = Math.max(from, span.from), b = Math.min(run.end, span.to);
      if (b <= a) continue;
      if (a > from) pieces.push(Object.assign({}, run, {start:from,end:a}));
      const f = span.style.font || {};
      const p = Object.assign({},run,{start:a,end:b, size:f.size || run.size,
        fill:xdTextPaint(span.style.fill) || run.fill});
      if ((f.family || f.style) && raw.slice(a,b).trim()) {
        p.family = f.family || run.family;
        p.style = /-Regular$/i.test(f.postscriptName || '') ? 'Regular' : f.style || run.style;
        p.ps = f.postscriptName;
      }
      pieces.push(p);
      from = b;
    }
    if (from < run.end || !raw.length) pieces.push(Object.assign({},run,{start:from}));
  }
  return {runs:pieces, lines};
}

function xdFitText(node, frame, lines, raw, lh, ctx, name) {
  if (frame.type === 'positioned' || !(frame.width > 0)) return;
  const width = frame.width;
  const unwrapped = node.height;
  node.resize(width,Math.max(0.01,unwrapped));
  node.textAutoResize = 'HEIGHT';
  // Check reflow without changing source characters or inserting hard breaks.
  let wraps = 0;
  for (let i = 1; i < lines.length; i++) {
    const index = lines[i].from;
    if (index > 0 && !/[\r\n]/.test(raw[index - 1])) wraps++;
  }
  if (lh > 0 && raw.length && lines.length) {
    const target = unwrapped + lh * wraps;
    const off = () => Math.abs(node.height-target) > Math.max(1,lh*0.45);
    if (off()) {
      const initialError = Math.abs(node.height-target);
      let bestError = initialError, best = width;
      const sign = node.height > target ? 1 : -1;
      for (const pct of [0.003,0.01,0.02,0.04]) {
        const candidate = width * (1 + sign*pct);
        node.resize(candidate,Math.max(0.01,node.height));
        node.textAutoResize = 'HEIGHT';
        const error = Math.abs(node.height-target);
        if (error < bestError) { best = candidate; bestError = error; }
        if (!off()) break;
      }
      node.resize(best,Math.max(0.01,node.height));
      node.textAutoResize = 'HEIGHT';
      if (off()) ctx.warn('请检查文字换行：' + String(name || raw).slice(0,45));
    }
  }
  if (frame.type === 'area' && frame.height > 0) {
    node.textAutoResize = 'NONE';
    node.resize(node.width,frame.height);
  }
}

// With a fixed line height Figma centres different font sizes in adjacent
// line boxes. XD spaces their baselines directly. Measure the gap on a
// two-character probe, and compensate only between explicit paragraphs.
function xdMixedLeading(node, runs, lines, raw, lh, ctx) {
  if (!lh || runs.length < 2 || !node.setRangeParagraphSpacing) return;
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i-1].from, b = lines[i].from;
    if (!(b > a) || raw[b-1] !== '\n' || !raw[b] || raw[b] === '\n') continue;
    const left = runs.find(r => r.start <= a && r.end > a);
    const right = runs.find(r => r.start <= b && r.end > b);
    if (!left || !right || left.size === right.size || left.end < b-1) continue;
    let probe, outline;
    try {
      probe = figma.createText();
      probe.fontName = left.face;
      probe.fontSize = left.size;
      probe.lineHeight = {unit:'PIXELS',value:lh};
      probe.characters = 'H\nH';
      if (right.face !== left.face) probe.setRangeFontName(2,3,right.face);
      probe.setRangeFontSize(2,3,right.size);
      probe.x = 0;
      probe.y = 0;
      outline = figma.flatten([probe]);
      const gap = outline.y + outline.height - xdBaseline(ctx,left.face,left.size,lh);
      const missing = lines[i].y - lines[i-1].y - gap;
      if (gap > 0 && missing > 0.5 && missing < lh) node.setRangeParagraphSpacing(a,b-1,missing);
    } catch (_) {
      ctx.warn('请检查混合字号的段间距：' + raw.slice(0,32));
    } finally {
      if (outline && !outline.removed) outline.remove();
      if (probe && !probe.removed) probe.remove();
    }
  }
}

// XD centres the ink in auto-height paragraphs without the space before
// a hard return. Figma counts that space, but ignores an end-of-text space.
// A one-space first-line indent compensates for the half-space offset while
// retaining the original text, tracking, font, box and paragraph alignment.
function xdCentreParagraphs(node, text, ctx) {
  if (!node.setRangeParagraphIndent || node.textAlignHorizontal !== 'CENTER' ||
      !text.frame || text.frame.type !== 'autoHeight' || !/ \n/.test(node.characters)) return 0;
  const raw=node.characters;
  let count=0;
  for (const para of text.paragraphs || []) {
    if (!para.lines || para.lines.length !== 1 || !para.lines[0].length) continue;
    const line=para.lines[0], a=line[0].from, b=line[line.length-1].to;
    if (!(b>a+1) || (a>0 && raw[a-1]!=='\n') || raw[b]!=='\n' ||
        raw[b-1]!==' ' || /\s/.test(raw[b-2])) continue;
    let probe;
    try {
      if (node.getRangeParagraphIndent && node.getRangeParagraphIndent(a,b)!==0) continue;
      const ls=node.getRangeLetterSpacing(b-1,b);
      if (ls.value!==0) continue;
      probe=figma.createText();
      probe.fontName=node.getRangeFontName(b-1,b);
      probe.fontSize=node.getRangeFontSize(b-1,b);
      probe.characters='H H'; const wide=probe.width;
      probe.characters='HH'; const space=wide-probe.width;
      if (!(space>0) || 2*(Math.abs(line[0].x)+space)>=node.width) continue;
      const h=node.height;
      node.setRangeParagraphIndent(a,b,space);
      if (Math.abs(node.height-h)>.1) node.setRangeParagraphIndent(a,b,0);
      else count++;
    } catch (_) {
      ctx.warn('请检查段落居中位置 · '+raw.slice(0,24));
    } finally {
      if (probe && !probe.removed) probe.remove();
    }
  }
  return count;
}

async function xdText(src, ctx) {
  const text = src.text || {}, raw = typeof text.rawText === 'string' ? text.rawText : '';
  const attrs = (src.style && src.style.textAttributes) || {}, frame = text.frame || {};
  const data = xdTextRanges(src,text,raw);
  const runs = data.runs, lines = data.lines;
  const lh = attrs.lineHeight > 0 ? attrs.lineHeight : 0;
  for (const run of runs) run.face = await resolveXdFont(ctx,run.family,run.style,run.ps);
  const first = runs[0], node = figma.createText();
  try {
    node.fontName = first.face;
    node.fontSize = first.size;
    node.characters = raw;
    node.textAutoResize = 'WIDTH_AND_HEIGHT';
    node.textAlignHorizontal = ({center:'CENTER',right:'RIGHT',justify:'JUSTIFIED'})[attrs.paragraphAlign] || 'LEFT';
    node.textAlignVertical = 'TOP';
    node.lineHeight = lh ? {unit:'PIXELS',value:lh} : {unit:'AUTO'};
    if (attrs.paragraphSpacing > 0) node.paragraphSpacing = attrs.paragraphSpacing;
    node.textCase = first.casing;
    node.letterSpacing = {unit:'PERCENT',value:first.spacing};
    node.textDecoration = first.decoration;
    if (first.fill) node.fills = first.fill;
    for (const run of runs) {
      const a = run.start, b = run.end;
      if (b <= a) continue;
      if (run.face !== first.face) node.setRangeFontName(a,b,run.face);
      if (run.size !== first.size) node.setRangeFontSize(a,b,run.size);
      if (run.casing !== first.casing) node.setRangeTextCase(a,b,run.casing);
      if (run.spacing !== first.spacing) node.setRangeLetterSpacing(a,b,{unit:'PERCENT',value:run.spacing});
      if (run.decoration !== first.decoration) node.setRangeTextDecoration(a,b,run.decoration);
      if (run.fill && run.fill !== first.fill) node.setRangeFills(a,b,run.fill);
      if (/^https?:\/\//i.test(run.url)) {
        try { node.setRangeHyperlink(a,b,{type:'URL',value:run.url}); }
        catch (_) { ctx.warn('链接未迁移：' + (src.name || raw.slice(0,25))); }
      }
    }
    xdFitText(node, frame, lines, raw, lh, ctx, src.name);
    if (!attrs.paragraphSpacing) xdMixedLeading(node, runs, lines, raw, lh, ctx);
    xdCentreParagraphs(node,text,ctx);
    const anchor = node.textAlignHorizontal === 'CENTER' ? 0.5 : node.textAlignHorizontal === 'RIGHT' ? 1 : 0;
    // Both fixed and auto-height frames store their left edge in the XD
    // transform. Only point text uses the paragraph alignment as its origin.
    const x = frame.width > 0 && frame.type !== 'positioned'
      ? (frame.width - node.width) * anchor : -node.width * anchor;
    const firstLineEnd = lines.length > 1 && lines[1].from > 0 ? lines[1].from : raw.length;
    let baseline = 0;
    for (const run of runs) {
      if (run.start >= firstLineEnd && run !== first) break;
      baseline = Math.max(baseline,xdBaseline(ctx,run.face,run.size,lh));
    }
    const y = ((lines[0] && lines[0].y) || 0) - baseline;
    return {node,x,y};
  } catch (e) {
    if (!node.removed) node.remove();
    throw e;
  }
}
