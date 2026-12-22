// verify-seed.mjs —— extension/data/seed.js 脱敏结果的独立验证工具
//
// 与 sanitize-seed.mjs 互补：sanitize 负责替换并在写出前自检；本脚本在写出后
// 从「原始真实 seed 备份」重新派生全部敏感词（同一套结构化启发式，不信任 sanitize
// 的内存状态），对已落盘的脱敏文件做独立复核。脚本本身不含任何真实数据。
//
// 用法：
//   node tools/verify-seed.mjs [备份文件路径]
//   备份路径缺省为 %TEMP%\seed-real-backup.js（build-seed.mjs 生成后、脱敏前的
//   原始 seed.js 副本，含真实数据，仅存本地，勿提交）。
//
// 检查项：
//   1. 输出带 SANITIZED-DEMO-DATA 标记；
//   2. 键结构（键名 + 值类型）与备份完全一致（保证演示模式可用）；
//   3. 备份中所有独立 6–12 位数字串在输出中消失（虚构 ID 段 40000000–40999999
//      除外；13 位以上时间戳被数字边界天然排除）；
//   4. 派生的真实人名 / 课程名 / 学校词在输出文本中消失；
//   5. 短 ID（4–5 位，来自 universityId / fid / uv_id 类字段）以独立数字形态消失；
//   6. 存在 tools/sanitize-extra.json（本地补充词表）时，其 persons / fragments
//      一并复核；
//   7. 输出可被 ESM 导入，platforms 结构完整。
//
// 退出码：0 = 全部通过；1 = 发现残留或结构异常。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'extension', 'data', 'seed.js');
const EXTRA_PATH = path.join(ROOT, 'tools', 'sanitize-extra.json');
const BACKUP_PATH = process.argv[2] || path.join(process.env.TEMP || '.', 'seed-real-backup.js');

const MARKER = 'export const SEED_STATE = ';
const SANITIZE_TAG = 'SANITIZED-DEMO-DATA';
const FAKE_LO = 40000000;
const FAKE_HI = 41000000; // 虚构 ID 段 [FAKE_LO, FAKE_HI)

function parseState(text) {
  const start = text.indexOf(MARKER);
  if (start < 0) throw new Error('未找到 ' + MARKER);
  let body = text.slice(start + MARKER.length).trimEnd();
  if (body.endsWith(';')) body = body.slice(0, -1);
  return JSON.parse(body);
}

if (!fs.existsSync(BACKUP_PATH)) {
  console.error('找不到备份文件：' + BACKUP_PATH);
  console.error('请先在脱敏前复制原始 seed.js（build-seed.mjs 生成后、sanitize 运行前）到该路径，或作为参数传入。');
  process.exit(1);
}
if (!fs.existsSync(SEED_PATH)) {
  console.error('找不到待验证文件：' + SEED_PATH);
  process.exit(1);
}

const bakText = fs.readFileSync(BACKUP_PATH, 'utf8');
const sanText = fs.readFileSync(SEED_PATH, 'utf8');
const bak = parseState(bakText);
const san = parseState(sanText);

const problems = [];
const report = (msg) => { problems.push(msg); console.log('  LEAK: ' + msg); };
const snippet = (idx, len) => {
  const s = Math.max(0, idx - 18);
  return '…' + sanText.slice(s, idx + len + 18).replace(/\s+/g, ' ') + '…';
};

// ---------------- 派生敏感词（与 sanitize-seed.mjs 同一套启发式） ----------------
const persons = new Set();
const courses = new Set();
const schools = new Set();
const shortIds = new Set(); // 4–5 位短 ID（仅字段级替换的 universityId / fid 等）

function addPerson(v) {
  const s = String(v || '').trim();
  if (/^[\u4e00-\u9fa5]{2,4}$/.test(s)) persons.add(s);
}
function addCourse(v) {
  const s = String(v || '').trim();
  if (s) courses.add(s);
}
function addSchool(v) {
  const s = String(v || '').trim();
  if (s) schools.add(s);
}
function addShortId(v) {
  const s = String(v).trim();
  if (/^\d{4,5}$/.test(s)) shortIds.add(s);
}

const PERSON_KEY = /^(teacher|author|nickname|nickName|realName|userName|user_name|displayName)$/i;
const SHORT_ID_KEY = /^(universityId|university_id|uvId|uv_id|fid)$/i;
const USER_SIBLING = ['user_id', 'userId', 'school_number', 'number', 'avatar', 'uid', 'fid', 'schoolNumber'];
const COURSE_SIBLING = ['courseId', 'classroomId', 'clazzid', 'cpi'];

function walk(node) {
  if (Array.isArray(node)) { for (const v of node) walk(v); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.name === 'string' && USER_SIBLING.some((k) => node[k] != null)) addPerson(node.name);
  if (typeof node.name === 'string' && COURSE_SIBLING.some((k) => node[k] != null)) addCourse(node.name);
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string') {
      if (/^(school|schoolName)$/i.test(k)) addSchool(v);
      else if (PERSON_KEY.test(k)) addPerson(v);
      if (SHORT_ID_KEY.test(k)) addShortId(v);
    } else if (typeof v === 'number' && SHORT_ID_KEY.test(k)) {
      addShortId(v);
    }
    walk(v);
  }
}
walk(bak);

// 顶层 user 与两平台 account 的显式字段
{
  const u = bak.user;
  if (u) {
    if (u.name) addPerson(u.name);
    if (u.school) addSchool(u.school);
    if (u.schoolName) addSchool(u.schoolName);
  }
  for (const plat of ['yuketang', 'chaoxing']) {
    const p = bak.platforms?.[plat];
    if (!p) continue;
    if (p.account) {
      if (p.account.name) addPerson(p.account.name);
      if (p.account.school) addSchool(p.account.school);
      if (p.account.schoolName) addSchool(p.account.schoolName);
    }
    for (const c of p.courses || []) {
      if (c && c.name) addCourse(c.name);
      if (c && c.teacher) addPerson(c.teacher);
    }
  }
}

// 本地补充词表（含真实数据，勿提交；存在时一并复核）
const extraPersons = new Set();
const extraFragments = [];
if (fs.existsSync(EXTRA_PATH)) {
  try {
    const extra = JSON.parse(fs.readFileSync(EXTRA_PATH, 'utf8'));
    for (const n of extra.persons || []) { const s = String(n).trim(); if (s) { persons.add(s); extraPersons.add(s); } }
    for (const f of extra.fragments || []) {
      if (Array.isArray(f) && f.length === 2 && f[0]) extraFragments.push([String(f[0]), String(f[1])]);
    }
  } catch { /* 补充文件损坏时跳过 */ }
}

console.log('派生敏感词：人名 ' + persons.size + '、课程 ' + courses.size + '、学校词 ' + schools.size +
  '、短 ID ' + shortIds.size + '、补充残片 ' + extraFragments.length +
  (fs.existsSync(EXTRA_PATH) ? '（含 sanitize-extra.json）' : '（无 sanitize-extra.json，残片不复核）'));

// ---------------- 检查 1：脱敏标记 ----------------
if (!sanText.includes(SANITIZE_TAG)) report('输出缺少 ' + SANITIZE_TAG + ' 标记（可能未经过 sanitize-seed.mjs）');

// ---------------- 检查 2：键结构一致 ----------------
function keyShape(n) {
  if (Array.isArray(n)) return '[' + n.map(keyShape).join(',') + ']';
  if (n && typeof n === 'object') return '{' + Object.keys(n).sort().map((k) => k + ':' + keyShape(n[k])).join(',') + '}';
  return typeof n;
}
if (keyShape(san) !== keyShape(bak)) report('键结构与备份不一致（演示模式可能不可用）');

// ---------------- 检查 3：独立 6–12 位数字串 ----------------
const bakRuns = new Set();
for (const m of bakText.matchAll(/(?<!\d)(\d{6,12})(?!\d)/g)) bakRuns.add(m[1]);
let outRuns = 0;
for (const m of sanText.matchAll(/(?<!\d)(\d{6,12})(?!\d)/g)) {
  const n = Number(m[1]);
  if (n >= FAKE_LO && n < FAKE_HI) continue; // 虚构 ID 段
  outRuns++;
  report('输出残留独立数字串 ' + m[1] + ' @ ' + snippet(m.index, m[1].length));
}
console.log('备份独立 6–12 位数字串：' + bakRuns.size + ' 个；输出残留：' + outRuns + ' 个');

// ---------------- 检查 4：文本词（裸子串） ----------------
for (const s of schools) {
  const i = sanText.indexOf(s);
  if (i >= 0) report('学校词残留 "' + s.slice(0, 3) + '***" @ ' + snippet(i, s.length));
}
for (const s of courses) {
  const i = sanText.indexOf(s);
  if (i >= 0) report('课程名残留 "' + s.slice(0, 3) + '***" @ ' + snippet(i, s.length));
}
for (const s of persons) {
  const i = sanText.indexOf(s);
  if (i >= 0) report('人名残留 "' + s.slice(0, 1) + '***" @ ' + snippet(i, s.length));
}
for (const [real] of extraFragments) {
  const i = sanText.indexOf(real);
  if (i >= 0) report('残片残留 "' + real.slice(0, 3) + '***" @ ' + snippet(i, real.length));
}

// ---------------- 检查 5：短 ID（数字边界） ----------------
for (const s of shortIds) {
  const re = new RegExp('(?<!\\d)' + s + '(?!\\d)');
  const m = re.exec(sanText);
  if (m) {
    const n = Number(s);
    if (!(n >= FAKE_LO && n < FAKE_HI)) report('短 ID 残留 ' + s + ' @ ' + snippet(m.index, s.length));
  }
}

// ---------------- 检查 6：不透明 token（hex / sign） ----------------
// 备份中所有 16+ 位连续十六进制 token（enc / bbsid / chapterEnc / workListEnc 等）
// 与 sign= URL 参数签名，都不得以原样出现在输出中。
const bakHex = [...new Set(bakText.match(/[0-9a-f]{16,}/g) || [])];
let hexLeak = 0;
for (const h of bakHex) {
  if (sanText.includes(h)) { hexLeak++; report('hex token 残留: ' + h.slice(0, 8) + '…'); }
}
const bakSign = new Set();
for (const m of bakText.matchAll(/(?:\?|&)sign=([^&\s"'\\]+)/gi)) bakSign.add(m[1]);
for (const m of bakText.matchAll(/"(?:course)?sign"\s*:\s*"([^"]+)"/gi)) bakSign.add(m[1]);
let signLeak = 0;
for (const sg of bakSign) {
  if (sanText.includes(sg)) { signLeak++; report('sign 残留: ' + sg.slice(0, 4) + '…'); }
}
console.log('备份 hex token：' + bakHex.length + ' 个（残留 ' + hexLeak + '）；备份 sign：' + bakSign.size + ' 个（残留 ' + signLeak + '）');

// ---------------- 检查 7：ESM 导入 ----------------
try {
  const mod = await import(pathToFileURL(SEED_PATH).href);
  const s = mod.SEED_STATE;
  const plats = Object.keys(s?.platforms || {});
  if (!plats.includes('yuketang') || !plats.includes('chaoxing')) report('导入后 platforms 结构不完整：' + JSON.stringify(plats));
  else console.log('ESM 导入正常；platforms: ' + plats.join(', '));
} catch (e) {
  report('ESM 导入失败：' + e.message);
}

// ---------------- 汇总 ----------------
if (problems.length) {
  console.log('=== 验证未通过：' + problems.length + ' 处问题 ===');
  process.exit(1);
}
console.log('=== 验证通过：0 处残留 ===');
