#!/usr/bin/env node
/**
 * 品牌色板校验：给定候选色，算 CIEDE2000 全配对距离（含 protan/deutan 模拟），
 * 断言「加入后不拉低现有最差配对」。
 *
 * 用法：node scripts/validate_palette.mjs '#aabbcc' '#ddeeff'
 */
const BASE = {
  'claude-code': '#e07a5f', 'ccmr': '#8b7cf6', 'codex': '#34c98e',
  'zcode': '#f2c14e', 'dsh': '#4ea8de', 'workbuddy': '#f78fb3', 'grok': '#e6edf3',
  'pi': '#2dd4bf', 'opencode': '#ff8c42',
  'antigravity': '#6d6875', 'kimi': '#95d5b2', 'qoder': '#9c6644', 'cursor': '#f2cc8f',
  'doubao': '#1d6cff', 'doubaowork': '#5c8fd0',
  'hermes': '#d946ef', 'minimax-code': '#d90429',
};

const toRgb = (hex) => {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
};
// sRGB → linear → XYZ(D65) → Lab
function toLab(hex) {
  const [r0, g0, b0] = toRgb(hex);
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [lin(r0), lin(g0), lin(b0)];
  const X = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const Y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.0;
  const Z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const [fx, fy, fz] = [f(X), f(Y), f(Z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
// 色觉障碍模拟（Brettel 1997 简化矩阵，用于 sRGB linear）
const CVD = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
};
function simLab(hex, kind) {
  const [r0, g0, b0] = toRgb(hex);
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [lin(r0), lin(g0), lin(b0)];
  const m = CVD[kind];
  const out = m.map((row) => row[0] * r + row[1] * g + row[2] * b).map((c) => Math.max(0, Math.min(1, c)));
  const enc = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
  const hex2 = '#' + out.map((c) => Math.round(enc(c) * 255).toString(16).padStart(2, '0')).join('');
  return toLab(hex2);
}
// CIEDE2000
function ciede2000(lab1, lab2) {
  const [L1, a1, b1] = lab1, [L2, a2, b2] = lab2;
  const kL = 1, kC = 1, kH = 1;
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
  const Cb = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)));
  const ap1 = a1 * (1 + G), ap2 = a2 * (1 + G);
  const Cp1 = Math.hypot(ap1, b1), Cp2 = Math.hypot(ap2, b2);
  const hp = (b, a) => { const h = Math.atan2(b, a) * 180 / Math.PI; return h < 0 ? h + 360 : h; };
  const hp1 = Cp1 === 0 ? 0 : hp(b1, ap1);
  const hp2 = Cp2 === 0 ? 0 : hp(b2, ap2);
  const dLp = L2 - L1, dCp = Cp2 - Cp1;
  let dhp = 0;
  if (Cp1 * Cp2 !== 0) {
    dhp = hp2 - hp1;
    if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(Cp1 * Cp2) * Math.sin((dhp * Math.PI / 180) / 2);
  const Lbp = (L1 + L2) / 2, Cbp = (Cp1 + Cp2) / 2;
  let hbp = hp1 + hp2;
  if (Cp1 * Cp2 !== 0) {
    if (Math.abs(hp1 - hp2) > 180) hbp = hbp < 360 ? (hbp + 360) / 2 : (hbp - 360) / 2;
    else hbp /= 2;
  }
  const T = 1 - 0.17 * Math.cos((hbp - 30) * Math.PI / 180) + 0.24 * Math.cos(2 * hbp * Math.PI / 180)
    + 0.32 * Math.cos((3 * hbp + 6) * Math.PI / 180) - 0.20 * Math.cos((4 * hbp - 63) * Math.PI / 180);
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + 0.015 * (Lbp - 50) ** 2 / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp, Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dTheta * Math.PI / 180) * Rc;
  return Math.sqrt((dLp / (kL * Sl)) ** 2 + (dCp / (kC * Sc)) ** 2 + (dHp / (kH * Sh)) ** 2
    + Rt * (dCp / (kC * Sc)) * (dHp / (kH * Sh)));
}

function worst(palette) {
  const names = Object.keys(palette);
  const res = {};
  for (const kind of ['normal', 'protan', 'deutan']) {
    const labs = {};
    for (const n of names) labs[n] = kind === 'normal' ? toLab(palette[n]) : simLab(palette[n], kind);
    let min = Infinity, pair = null;
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const d = ciede2000(labs[names[i]], labs[names[j]]);
        if (d < min) { min = d; pair = [names[i], names[j]]; }
      }
    }
    res[kind] = { min, pair };
  }
  return res;
}

const candidates = process.argv.slice(2);
if (!candidates.length) { console.error('用法: node validate_palette.mjs #hex [...]'); process.exit(1); }

const before = worst(BASE);
console.log(`=== 基线（现有 ${Object.keys(BASE).length} 色）===`);
for (const k of Object.keys(before)) {
  console.log(`  ${k.padEnd(7)} 最差 ΔE ${before[k].min.toFixed(2).padStart(6)}  ${before[k].pair.join(' / ')}`);
}

const names = ['trae', 'omp', 'codebuddy'];
const after = { ...BASE };
candidates.forEach((c, i) => { after[names[i] || `new${i}`] = c; });
const res = worst(after);

console.log(`\n=== 加入后（${Object.keys(after).length} 色）===`);
let ok = true;
for (const k of Object.keys(res)) {
  const worse = res[k].min < before[k].min - 0.01;
  if (k === 'normal' && worse) ok = false;
  console.log(`  ${k.padEnd(7)} 最差 ΔE ${res[k].min.toFixed(2).padStart(6)}  ${res[k].pair.join(' / ')}  ${worse ? '← 拉低了基线' : '（未拉低）'}`);
}
console.log('\n各候选最近邻：');
for (let i = 0; i < candidates.length; i++) {
  const me = names[i], mine = toLab(candidates[i]);
  let min = Infinity, near = null;
  for (const n of Object.keys(after)) {
    if (n === me) continue;
    const d = ciede2000(mine, toLab(after[n]));
    if (d < min) { min = d; near = n; }
  }
  console.log(`  ${me.padEnd(11)} ${candidates[i]} → 最近 ${near} ΔE ${min.toFixed(2)}`);
}
console.log('\n结论：' + (ok ? '常态最差配对未被拉低，可接受' : '常态最差配对变差，需换色'));
process.exit(ok ? 0 : 1);
