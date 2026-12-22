// 生成扩展图标 icons/icon{16,32,48,128}.png（纯 Node，无外部依赖）
// 设计：奶油纸感圆角底 + 墨绿罗盘环 + 珊瑚橙/琥珀金指针
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '..', 'extension', 'icons');
fs.mkdirSync(OUT, { recursive: true });

// ---------------- PNG 编码 ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng(w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------- 绘制工具 ----------------
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay, bax = bx - ax, bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

// 颜色采样：坐标为归一化到 [-1,1] 的像素中心
const C_BG_TL = hex('#FEFAF1');
const C_BG_BR = hex('#EDE0C8');
const C_RING_A = hex('#1C5545');
const C_RING_B = hex('#2F8168');
const C_CORAL = hex('#E2684A');
const C_GOLD = hex('#E3AE4A');
const C_CREAM = hex('#FFF9EC');

function shade(x, y) {
  // 返回 [r,g,b,a]（0-255, a 0-1）
  // 1) 圆角方形底
  const dBox = sdRoundedBox(x, y, 0.94, 0.94, 0.42);
  if (dBox > 0.02) return null;
  const tbg = clamp01((x + y + 2) / 4);
  let col = mix(C_BG_TL, C_BG_BR, tbg * 0.9);
  let alpha = 1;

  // 2) 罗盘环
  const rr = Math.hypot(x, y);
  const ringR = 0.6;
  const ringW = 0.125;
  const dRing = Math.abs(rr - ringR) - ringW / 2;
  if (dRing < 0.012) {
    const tr = clamp01((y + x + 1.2) / 2.4);
    const rc = mix(C_RING_A, C_RING_B, tr);
    const cov = clamp01(0.5 - dRing / 0.02);
    col = mix(col, rc, cov);
  }

  // 3) 方位刻度（四向小点，在环外侧）
  for (let i = 0; i < 4; i++) {
    const ang = (i * Math.PI) / 2;
    const tx = Math.cos(ang) * 0.6;
    const ty = Math.sin(ang) * 0.6;
    const dd = Math.hypot(x - tx, y - ty) - 0.062;
    if (dd < 0.012) {
      const cov = clamp01(0.5 - dd / 0.02);
      col = mix(col, C_CREAM, cov);
    }
  }

  // 4) 指针：珊瑚橙（北） + 琥珀金（南）菱形
  const lx = Math.abs(x);
  // 北针：顶点 (0,-0.4)，底边 y=0 宽 0.15
  const northEdge = (yy) => 0.15 * clamp01((yy - -0.4) / 0.4);
  if (y <= 0.0 && y >= -0.4 && lx <= northEdge(y) + 0.01) {
    const d = lx - northEdge(y);
    const cov = y < -0.39 || y > -0.01 ? clamp01(0.5 - d / 0.02) : clamp01(0.5 - d / 0.018);
    col = mix(col, C_CORAL, cov);
  }
  // 南针：顶点 (0,0.34)，底边 y=0 宽 0.15
  const southEdge = (yy) => 0.15 * clamp01((0.34 - yy) / 0.34);
  if (y >= 0.0 && y <= 0.34 && lx <= southEdge(y) + 0.01) {
    const d = lx - southEdge(y);
    const cov = y < 0.01 || y > 0.33 ? clamp01(0.5 - d / 0.02) : clamp01(0.5 - d / 0.018);
    col = mix(col, C_GOLD, cov);
  }

  // 5) 中心圆点
  const dCenter = rr - 0.085;
  if (dCenter < 0.012) {
    const cov = clamp01(0.5 - dCenter / 0.02);
    col = mix(col, C_CREAM, cov);
  }
  const dDot = rr - 0.042;
  if (dDot < 0.01) {
    const cov = clamp01(0.5 - dDot / 0.02);
    col = mix(col, C_RING_A, cov);
  }

  return [Math.round(col[0]), Math.round(col[1]), Math.round(col[2]), alpha];
}

function render(size) {
  const SS = 4;
  const out = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = ((px + (sx + 0.5) / SS) / size) * 2 - 1;
          const y = ((py + (sy + 0.5) / SS) / size) * 2 - 1;
          const c = shade(x, y);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            a += 1;
          }
        }
      }
      const n = SS * SS;
      const alpha = a / n;
      const i = (py * size + px) * 4;
      if (a > 0) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round(alpha * 255);
      }
    }
  }
  return out;
}

for (const size of [16, 32, 48, 128]) {
  const rgba = render(size);
  const png = encodePng(size, size, rgba);
  const file = path.join(OUT, `icon${size}.png`);
  fs.writeFileSync(file, png);
  console.log('icon written:', file, `(${png.length} bytes)`);
}
