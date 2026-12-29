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
