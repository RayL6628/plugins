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
