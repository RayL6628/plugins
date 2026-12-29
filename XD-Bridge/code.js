// Geometry is in the shape's own coordinate system. Return the origin separately
// so the caller can apply the full parent transform, including rotations.
function xdShape(src, ctx) {
  const s = src.shape || src;
  const n = v => Number.isFinite(+v) ? +v : 0;
  const size = v => Math.max(0.01, Math.abs(n(v)));
  let node, x = n(s.x), y = n(s.y);
  try {
    switch (s.type) {
      case 'rect':
      case 'rectangle': {
        node = figma.createRectangle();
        x += Math.min(0, n(s.width));
        y += Math.min(0, n(s.height));
        node.resize(size(s.width), size(s.height));
        const r = s.r || s.radii || s.cornerRadii || s.cornerRadius || s.rx;
        if (r) {
          const radii = typeof r !== 'object' ? [r] : Array.isArray(r) ? r :
            [r.topLeft, r.topRight, r.bottomRight, r.bottomLeft];
          const corners = ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'];
          corners.forEach((k, i) => {
            const v = radii[i % radii.length];
            node[k] = Math.max(0, n(v && typeof v === 'object' ? v.x : v));
          });
        }
        break;
      }
      case 'ellipse':
      case 'circle': {
        const rx = Math.abs(n(s.rx || s.r || s.width / 2));
        const ry = Math.abs(n(s.ry || s.r || s.height / 2));
        x = s.cx == null ? x : n(s.cx) - rx;
        y = s.cy == null ? y : n(s.cy) - ry;
        node = figma.createEllipse();
        node.resize(size(rx * 2), size(ry * 2));
        break;
      }
      case 'line':
        if (n(s.y1) === n(s.y2) && n(s.x1) !== n(s.x2)) {
          node = figma.createLine();
          x = Math.min(n(s.x1), n(s.x2));
          y = n(s.y1);
          node.resize(size(n(s.x2) - n(s.x1)), 0);
          break;
        }
        // Vertical or diagonal lines use a two-point vector so no extra
        // rotation is needed when positioning them under transformed parents.
      default: {
        let d = s.path || s.d;
        if (s.type === 'line') d = ['M', n(s.x1), n(s.y1), 'L', n(s.x2), n(s.y2)].join(' ');
        if (!d && s.points) {
          const xy = typeof s.points === 'string' ? s.points :
            s.points.map(p => Array.isArray(p) ? p.join(' ') :
              typeof p === 'object' ? n(p.x) + ' ' + n(p.y) : n(p)).join(' ');
          d = 'M ' + xy + (s.type === 'polyline' ? '' : ' Z');
        }
        if (typeof d !== 'string' || !d.trim()) throw Error('无法识别几何类型 ' + s.type);
        const style = src.style || {};
        const filled = !!style.fill && style.fill.type !== 'none';
        const path = xdNormalizePath(d, filled);
        const rule = String(s.windingRule || s.fillRule || style.fillRule || '').toLowerCase();
        const winding = /even.?odd/.test(rule) ? 'EVENODD' : 'NONZERO';
        x = path.x;
        y = path.y;
        node = figma.createVector();
        node.vectorPaths = [{ windingRule: path.closed ? winding : 'NONE', data: path.data }];
        break;
      }
    }
    return { node, x, y };
  } catch (e) {
    if (node && !node.removed) node.remove();
    throw e;
  }
}

// XD frequently stores paths at large, sometimes negative canvas coordinates.
// Calculate true Bézier bounds before rounding to avoid losing detail in Figma.
function xdNormalizePath(d, filled) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
  const out = [];
  let i = 0, cmd = '', previous = '', x = 0, y = 0, sx = 0, sy = 0;
  let cx = 0, cy = 0, minX = Infinity, minY = Infinity, closed = false, active = false;
  function next() {
    const v = +tokens[i++];
    if (!Number.isFinite(v)) throw Error('路径坐标无效');
    return v;
  }
  function add(op, px, py) {
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    x = px;
    y = py;
    out.push([op, x, y]);
  }
  function close() {
    if (!active) return;
    out.push(['Z']);
    closed = true;
    active = false;
    x = sx;
    y = sy;
  }
  function endContour() {
    // In XD, many compound glyph paths meet their starting point without Z.
    // A Figma path needs explicit closure for each filled contour.
    if (active && (filled || (Math.abs(x - sx) < 1e-5 && Math.abs(y - sy) < 1e-5))) close();
  }
  function cubicMin(p0, p1, p2, p3) {
    const a = p3 - 3 * p2 + 3 * p1 - p0, b = 2 * (p2 - 2 * p1 + p0), c = p1 - p0;
    let m = Math.min(p0, p3);
    function test(t) {
      if (t > 0 && t < 1) {
        const u = 1 - t;
        m = Math.min(m, u*u*u*p0 + 3*u*u*t*p1 + 3*u*t*t*p2 + t*t*t*p3);
      }
    }
    if (Math.abs(a) < 1e-12) {
      if (Math.abs(b) > 1e-12) test(-c / b);
    } else {
      const disc = b*b - 4*a*c;
      if (disc >= 0) {
        const root = Math.sqrt(disc);
        test((-b + root) / (2*a));
        test((-b - root) / (2*a));
      }
    }
    return m;
  }
  function cubic(ax, ay, bx, by, px, py) {
    minX = Math.min(minX, cubicMin(x, ax, bx, px));
    minY = Math.min(minY, cubicMin(y, ay, by, py));
    out.push(['C', ax, ay, bx, by, px, py]);
    cx = bx;
    cy = by;
    x = px;
    y = py;
  }
  // SVG endpoint-parameterized elliptical arc, split into cubic segments of
  // at most 45 degrees. Figma's vectorPaths accepts no arc command.
  function arc(rx, ry, angle, large, sweep, px, py) {
    rx = Math.abs(rx);
    ry = Math.abs(ry);
    if (x === px && y === py) return;
    if (!rx || !ry) return add('L', px, py);
    const a = angle * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
    const u = (cs * (x - px) + sn * (y - py)) / 2;
    const v = (cs * (y - py) - sn * (x - px)) / 2;
    const scale = Math.max(1, Math.sqrt(u*u/(rx*rx) + v*v/(ry*ry)));
    rx *= scale;
    ry *= scale;
    const k = (large === sweep ? -1 : 1) *
      Math.sqrt(Math.max(0, 1 / (u*u/(rx*rx) + v*v/(ry*ry)) - 1));
    const dx = k * rx * v / ry, dy = -k * ry * u / rx;
    const mx = (x + px) / 2 + cs * dx - sn * dy;
    const my = (y + py) / 2 + sn * dx + cs * dy;
    let t = Math.atan2((v - dy) / ry, (u - dx) / rx);
    let dt = Math.atan2((-v - dy) / ry, (-u - dx) / rx) - t;
    if (sweep && dt < 0) dt += Math.PI * 2;
    if (!sweep && dt > 0) dt -= Math.PI * 2;
    const count = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 4)));
    dt /= count;
    const h = 4 / 3 * Math.tan(dt / 4);
    function point(t, o) {
      const aa = rx * (Math.cos(t) - o * Math.sin(t));
      const bb = ry * (Math.sin(t) + o * Math.cos(t));
      return [mx + aa * cs - bb * sn, my + aa * sn + bb * cs];
    }
    for (let j = 0; j < count; j++) {
      const p = point(t, h);
      t += dt;
      const q = point(t, -h), r = j === count - 1 ? [px, py] : point(t, 0);
      cubic(p[0], p[1], q[0], q[1], r[0], r[1]);
    }
  }
  while (i < tokens.length) {
    if (/^[a-z]$/i.test(tokens[i])) cmd = tokens[i++];
    const op = cmd.toUpperCase(), rel = op !== cmd;
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (!out.length && op !== 'M') throw Error('路径缺少起点');
    if (op === 'M') {
      endContour();
      sx = next() + ox;
      sy = next() + oy;
      active = true;
      add('M', sx, sy);
      cmd = rel ? 'l' : 'L';
    } else if (op === 'Z') {
      close();
      cmd = '';
    } else if (op === 'L') add('L', next() + ox, next() + oy);
    else if (op === 'H') add('L', next() + ox, y);
    else if (op === 'V') add('L', x, next() + oy);
    else if (op === 'C' || op === 'S') {
      const reflect = previous === 'C' || previous === 'S';
      const ax = op === 'C' ? next() + ox : reflect ? 2*x - cx : x;
      const ay = op === 'C' ? next() + oy : reflect ? 2*y - cy : y;
      cubic(ax, ay, next() + ox, next() + oy, next() + ox, next() + oy);
    } else if (op === 'Q' || op === 'T') {
      const reflect = previous === 'Q' || previous === 'T';
      const ax = op === 'Q' ? next() + ox : reflect ? 2*x - cx : x;
      const ay = op === 'Q' ? next() + oy : reflect ? 2*y - cy : y;
      const px = next() + ox, py = next() + oy;
      cubic((x + 2*ax)/3, (y + 2*ay)/3, (px + 2*ax)/3, (py + 2*ay)/3, px, py);
      cx = ax;
      cy = ay;
    } else if (op === 'A') arc(next(), next(), next(), next(), next(), next() + ox, next() + oy);
    else throw Error('路径命令无效 ' + cmd);
    previous = op;
  }
  endContour();
  if (out.length < 2) throw Error('路径不完整');
  const data = out.map(segment => {
    for (let j = 1; j < segment.length; j++) {
      const v = segment[j] - (j % 2 ? minX : minY);
      segment[j] = Math.round(v * 1e6) / 1e6;
    }
    return segment.join(' ');
  }).join(' ');
  return { x: minX, y: minY, data, closed };
}


// XD AGC paints -> editable Figma paints. No layer coordinates are changed here.
function applyPaint(node, src, ctx, box) {
  const style = src.style || {};
  const name = src.name || src.id || src.type;
  const warn = msg => ctx.warn(name + ' · ' + msg);
  const number = (value, fallback) => typeof value === 'number' && isFinite(value) ? value : fallback;
  const unit = value => Math.max(0, Math.min(1, value));
  const ux = obj => obj && obj.meta && obj.meta.ux || {};
  const w = Math.max(0.0001, number(box && box.w, node.width || 1));
  const h = Math.max(0.0001, number(box && box.h, node.height || 1));

  function rgba(c) {
    const v = c && c.value != null ? c.value : c || {};
    if (typeof v === 'number') {
      return {r: ((v >>> 16) & 255) / 255, g: ((v >>> 8) & 255) / 255,
        b: (v & 255) / 255, a: (v >>> 24) / 255};
    }
    return {r: unit((v.r || 0) / 255), g: unit((v.g || 0) / 255),
      b: unit((v.b || 0) / 255), a: unit(number(c && c.alpha, number(v.a, 1)))};
  }

  function imagePaint(pattern) {
    const m = ux(pattern);
    const hrefKey = String(pattern.href || '').match(/resources\/([\w.-]+)$/);
    const uid = m.uid || pattern.uid || pattern.ref || (hrefKey && hrefKey[1]);
    const img = ctx.images[uid];
    if (!img || !img.hash) { warn('找不到图片 ' + uid); return null; }
    const behavior = m.scaleBehavior || 'cover';
    const iw = pattern.width || img.width || w;
    const ih = pattern.height || img.height || h;
    const sx = number(m.scaleX, number(m.scale, 1)) * (m.flipX ? -1 : 1);
    const sy = number(m.scaleY, number(m.scale, 1)) * (m.flipY ? -1 : 1);
    const ox = number(m.offsetX, 0), oy = number(m.offsetY, 0);
    const fit = behavior === 'contain' || behavior === 'fit';
    const stretch = behavior === 'fill' || behavior === 'stretch';
    const imageHash = img.hash;
    if (!stretch && !ox && !oy && sx === 1 && sy === 1) {
      return {type: 'IMAGE', imageHash, scaleMode: fit ? 'FIT' : 'FILL'};
    }
    // XD places a centred cover/contain/stretched image, then scales it about
    // its centre and translates in pre-zoom image units. Figma CROP expects the inverse
    // mapping, from normalized box coordinates into normalized image space.
    const scale = fit ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
    const ax = w / ((stretch ? w : iw * scale) * (sx || 1));
    const ay = h / ((stretch ? h : ih * scale) * (sy || 1));
    return {type: 'IMAGE', imageHash, scaleMode: 'CROP', imageTransform: [
      [ax, 0, 0.5 - ax * 0.5 - ox / (sx || 1)], [0, ay, 0.5 - ay * 0.5 - oy / (sy || 1)]
    ]};
  }

  function gradientPaint(g) {
    const shared = ctx.resources && ctx.resources.gradients || {};
    const data = ux(g).gradientResources || shared[g.ref] || g;
    const stops = (data.stops || []).map(s => ({
      position: unit(number(s.offset, 0)), color: rgba(s.color)
    })).sort((a, b) => a.position - b.position);
    if (!stops.length) { warn('渐变缺少颜色'); return null; }
    if (stops.length === 1) stops.push({position: 1, color: stops[0].color});
    const globalUnits = g.units === 'userSpaceOnUse';
    const x = value => globalUnits ? (value - (box.x || 0)) / w : value;
    const y = value => globalUnits ? (value - (box.y || 0)) / h : value;
    let gradientTransform;
    let type = 'GRADIENT_LINEAR';
    if (data.type === 'radial' || g.type === 'radial') {
      type = 'GRADIENT_RADIAL';
      const cx = x(number(g.cx, 0.5)), cy = y(number(g.cy, 0.5));
      const rx = (g.rx || g.r || 0.5) / (globalUnits ? w : 1);
      const ry = (g.ry || g.r || 0.5) / (globalUnits ? h : 1);
      gradientTransform = [[0.5 / rx, 0, 0.5 - cx * 0.5 / rx],
                           [0, 0.5 / ry, 0.5 - cy * 0.5 / ry]];
      if ((g.fx != null && g.fx !== g.cx) || (g.fy != null && g.fy !== g.cy)) {
        warn('偏心径向渐变已近似处理');
      }
    } else {
      const x1 = x(number(g.x1, 0)), y1 = y(number(g.y1, 0));
      const dx = x(number(g.x2, 1)) - x1, dy = y(number(g.y2, 0)) - y1;
      const d2 = dx * dx + dy * dy;
      if (d2 < 1e-12) {
        const c = stops[stops.length - 1].color;
        return {type: 'SOLID', color: {r: c.r, g: c.g, b: c.b}, opacity: c.a};
      }
      // Figma's canonical linear handles are (0, .5) and (1, .5).
      gradientTransform = [[dx / d2, dy / d2, -(dx * x1 + dy * y1) / d2],
        [-dy / d2, dx / d2, 0.5 + (dy * x1 - dx * y1) / d2]];
    }
    return {type, gradientStops: stops, gradientTransform};
  }

  function paints(value) {
    if (!value || value.type === 'none') return [];
    let paint;
    if (value.type === 'solid') {
      const c = rgba(value.color);
      paint = {type: 'SOLID', color: {r: c.r, g: c.g, b: c.b}, opacity: c.a};
    } else if (value.type === 'gradient') paint = gradientPaint(value.gradient || value);
    else if (value.type === 'pattern') paint = imagePaint(value.pattern || value);
    else { warn('未支持的填充 ' + value.type); return []; }
    if (!paint) return [];
    if (value.opacity != null) paint.opacity = unit(number(paint.opacity, 1) * value.opacity);
    if (value.visible === false) paint.visible = false;
    return [paint];
  }

  function effects(filters) {
    const result = [];
    for (const filter of filters) {
      const p = filter.params || filter;
      const visible = filter.visible !== false;
      const type = String(filter.type).replace(/^uxdesign#/, '');
      if (type === 'blur') {
        result.push({type: p.backgroundEffect ? 'BACKGROUND_BLUR' : 'LAYER_BLUR',
          radius: Math.max(0, number(p.blurAmount, 0)), visible});
        if (visible && p.backgroundEffect && p.brightnessAmount) warn('背景模糊亮度需要核对');
      } else if (type === 'dropShadow' || type === 'innerShadow') {
        const shadows = p.dropShadows || p.innerShadows || p.shadows || [p];
        for (const s of shadows) {
          result.push({type: type === 'innerShadow' ? 'INNER_SHADOW' : 'DROP_SHADOW',
            color: rgba(s.color || {alpha: 0.25}), offset: {x: s.dx || 0, y: s.dy || 0},
            radius: Math.max(0, number(s.r, number(s.blur, 0))), spread: s.spread || 0,
            visible: visible && s.visible !== false, blendMode: 'NORMAL'});
        }
      } else if (visible) warn('未支持的效果 ' + type);
    }
    return result;
  }

  if (style.opacity != null) node.opacity = unit(style.opacity);
  if (style.blendMode || style.isolation === 'isolate') {
    const blend = String(style.blendMode || 'normal').replace(/([a-z])([A-Z])/g, '$1_$2')
      .replace(/[- ]/g, '_').toUpperCase();
    try { node.blendMode = blend; } catch (e) { warn('混合模式 ' + blend + ' 无法应用'); }
  }
  if (Array.isArray(style.filters)) {
    try { node.effects = effects(style.filters); } catch (e) { warn('效果转换失败 ' + e.message); }
  }
  if (src.type === 'group' || node.type === 'GROUP') return;
  // Solid text colors can differ by character; preserve the rich text runs.
  const text = src.type === 'text' || node.type === 'TEXT';
  const texture = style.fill && (style.fill.type === 'gradient' || style.fill.type === 'pattern');
  if (node.type !== 'LINE' && (!text || texture)) {
    try {
      const fills = !style.fill && src.type === 'artboard'
        ? [{type: 'SOLID', color: {r: 1, g: 1, b: 1}}] : paints(style.fill);
      const blur = Array.isArray(style.filters) && style.filters.find(f =>
        f.visible !== false && f.params && f.params.backgroundEffect && f.params.fillOpacity != null);
      if (blur) for (const fill of fills) {
        fill.opacity = unit(number(fill.opacity, 1) * blur.params.fillOpacity);
      }
      node.fills = fills;
    } catch (e) { warn('填充转换失败 ' + e.message); }
  }
  try {
    const stroke = style.stroke;
    node.strokes = paints(stroke);
    if (!stroke || stroke.type === 'none') return;
    node.strokeWeight = Math.max(0, number(stroke.width, 1));
    node.strokeAlign = stroke.align === 'inside' ? 'INSIDE' :
      stroke.align === 'outside' ? 'OUTSIDE' : 'CENTER';
    if (stroke.cap) node.strokeCap = stroke.cap === 'round' ? 'ROUND' :
      stroke.cap === 'square' ? 'SQUARE' : 'NONE';
    if (stroke.join) node.strokeJoin = stroke.join === 'round' ? 'ROUND' :
      stroke.join === 'bevel' ? 'BEVEL' : 'MITER';
    const dash = stroke.dashArray || stroke.dashes || stroke.dash;
    if (Array.isArray(dash) && dash.length) node.dashPattern = dash;
  } catch (e) { warn('描边转换失败 ' + e.message); }
}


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
