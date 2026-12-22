// sanitize-seed.mjs —— extension/data/seed.js 脱敏工具
//
// 把演示种子数据里的真实姓名 / 学校名 / 课程名 / 平台 ID 全部替换为虚构演示值，
// 使 seed.js 可以安全地提交到公开仓库或随扩展分发。
//
// 用法：
//   node tools/sanitize-seed.mjs           就地重写 extension/data/seed.js
//   （可选）tools/sanitize-extra.json      补充的真实人名列表（本地文件，勿提交），
//                                         用于全局替换仅在长文本中出现的姓名
//
// 设计原则（避免误伤）：
//   - 本脚本不包含任何真实数据：敏感词全部在运行时从 seed.js 程序化收集。
//   - 人名只从结构化字段收集（account.name、course.teacher、author/nickname 等 key、
//     带 user_id/school_number/avatar 等兄弟键的用户对象），不用文本启发式，
//     防止「签到」「第一章」这类内容词被误当人名全局替换。
//   - ≥3 字的人名参与全局字符串替换（覆盖待办标题等长文本中的嵌入）；
//     2 字人名默认只做字段级精准替换（短词全局替换风险高），
//     写入 sanitize-extra.json 的 persons 后则强制全局替换。
//   - 课程名/学校词/残片：全局替换，全部合并按长度降序，长词先换避免子串误伤。
//   - ID 收集覆盖三类来源：语义字段（account/teacher 等）、裸数字字段（章节/回复/
//     评论 id 等）、所有字符串与键内边界匹配的 6–12 位数字串（URL、待办 key、标题）。
//   - 不透明 token 单独收集：16+ 位连续十六进制（enc / bbsid / chapterEnc / workListEnc
//     等）与 URL 参数 sign= 签名——它们不含足够长的数字串，数字收集器覆盖不到，必须
//     整体替换为等长纯字母虚构值（零数字，天然不触发数字兜底网）。
//   - ID 替换按「数字边界」（(?<!\d)ID(?!\d)），只换完整数字，绝不截断 13 位
//     时间戳等长数字中的偶然子串；学校 ID（universityId）另做 URL 参数与数字
//     字段的定向替换。
//   - 校验兜底网：输出不得残留任何非虚构段的独立 6–12 位数字，漏网的嵌入 ID
//     一律拦下；13 位以上时间戳天然被数字边界排除。
//   - 输出自动校验：残留任何收集到的真实词、或键数量变化，即中止不写入。
//   - 重写后文件头部带 SANITIZED-DEMO-DATA 标记，重复运行拒绝执行。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'extension', 'data', 'seed.js');
const EXTRA_PATH = path.join(ROOT, 'tools', 'sanitize-extra.json');

const MARKER = 'export const SEED_STATE = ';
const SANITIZE_TAG = 'SANITIZED-DEMO-DATA';

// 虚构人名池（演示数据用，按收集顺序分配）
const PERSON_POOL = [
  '张三', '李四', '王五', '赵六', '钱七', '孙八', '周九', '吴十',
  '王小明', '李秀兰', '张国栋', '刘春梅', '赵国庆', '陈晓东', '黄丽华', '徐要强',
];

// 虚构课程池：已对照真实课表逐一排除（任何真实课程名都不是池名的子串，反之亦然），
// 全部为常见通用课程名，刻意避开任何真实课表特征
const COURSE_POOL = [
  '大学计算机基础', '高等数学（上）', '线性代数', '大学英语（A）', '大学物理实验',
  '数据结构与算法', '概率论与数理统计', '中国近现代史纲要', '创新创业基础', '心理健康教育',
  '体育选项（武术）', '程序设计基础', '电路分析基础', '机械制图', '美学与人生',
  '人际沟通心理学', 'Linux系统管理', '电子商务概论', '职业规划与就业指导', '音乐鉴赏',
];

const UNIVERSITY_FAKE = '1001'; // 虚构学校 ID

const text = fs.readFileSync(SEED_PATH, 'utf8');
if (text.includes(SANITIZE_TAG)) {
  console.error('seed.js 已带脱敏标记，拒绝重复处理。如需重新生成：先运行 build-seed.mjs 再运行本脚本。');
  process.exit(1);
}
const start = text.indexOf(MARKER);
if (start < 0) {
  console.error('未找到 ' + MARKER);
  process.exit(1);
}
let body = text.slice(start + MARKER.length).trimEnd();
if (body.endsWith(';')) body = body.slice(0, -1);
const state = JSON.parse(body);

// ---------------- 收集 ----------------
const persons = new Map(); // 真实名 -> 虚构名
const courses = new Map(); // 真实课程名 -> 虚构课程名
const schools = new Set(); // 真实学校词
const ids = new Map();     // 真实 ID 字符串 -> 虚构 ID 字符串

function addPerson(v) {
  const s = String(v || '').trim();
  if (!/^[\u4e00-\u9fa5]{2,4}$/.test(s)) return; // 只认整词姓名
  if (!persons.has(s)) persons.set(s, PERSON_POOL[persons.size % PERSON_POOL.length]);
}
function addCourse(v) {
  const s = String(v || '').trim();
  if (!s) return;
  if (!courses.has(s)) courses.set(s, COURSE_POOL[courses.size % COURSE_POOL.length]);
}
function addSchool(v) {
  const s = String(v || '').trim();
  if (s) schools.add(s);
}
function addId(v) {
  const s = String(v).trim();
  if (!s || !/^\d{4,12}$/.test(s)) return;
  if (!ids.has(s)) ids.set(s, String(40000000 + ids.size * 137));
}
function collectEmbedded(s) {
  // 边界匹配：只收集完整的 6–12 位数字串，13 位时间戳等长数字天然被排除
  for (const m of String(s).matchAll(/(?<!\d)(\d{6,12})(?!\d)/g)) addId(m[1]);
}

// 不透明 token：enc / bbsid / chapterEnc / workListEnc 等十六进制标识（纯 [0-9a-f]，
// 通常 32 位，内部不一定含 6–12 位连续数字，数字收集器覆盖不到），以及雨课堂 mooc-api
// 的 sign 签名（混合大小写字母数字、约 11 位、嵌在 URL 的 sign= 参数里）。二者都是真实
// 平台标识，必须整体替换为虚构值，否则会随 URL / 字段泄漏到公开仓库。
const hexTokens = new Map();  // 真实 hex token -> 虚构 hex token
const signTokens = new Map(); // 真实 sign -> 虚构 sign

// 确定性虚构 token：长度与真实 token 相同、只含字母（零数字，天然不触发 6–12 位数字兜底网）
function fakeOpaqueToken(len, idx, alphabet) {
  let s = (idx * 2654435761 + 1013904223) >>> 0;
  let out = '';
  for (let i = 0; i < len; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    out += alphabet[s % alphabet.length];
  }
  return out;
}
function addHexToken(tok) {
  if (!hexTokens.has(tok)) hexTokens.set(tok, fakeOpaqueToken(tok.length, hexTokens.size, 'abcdef'));
}
function addSignToken(tok) {
  const s = String(tok).trim();
  if (s && !signTokens.has(s)) signTokens.set(s, fakeOpaqueToken(s.length, signTokens.size, 'abcdefghijklmnopqrstuvwxyz'));
}
// 从一个字符串里收集不透明 token：16+ 位连续 hex、以及 URL 参数 sign=（须以 ? 或 & 开头，
// 避免把 design= 这类含 "sign=" 子串的单词误当签名）
function collectOpaque(s) {
  const str = String(s);
  for (const m of str.matchAll(/[0-9a-f]{16,}/g)) addHexToken(m[0]);
  for (const m of str.matchAll(/(?:\?|&)sign=([^&\s"'\\]+)/g)) addSignToken(m[1]);
}

// 补充敏感词（本地文件 sanitize-extra.json，含真实数据，勿提交）：
//   persons   —— 真实人名；加入后即使只有 2 字也强制全局替换（用户显式确认过）
//   fragments —— [[真实残片, 替换值], ...]；课程名/校名的残片或特色短语（如地域词、标语），
//                用于全局替换只以碎片形式出现的敏感内容
const extraPersons = new Set();
const extraFragments = [];
if (fs.existsSync(EXTRA_PATH)) {
  try {
    const extra = JSON.parse(fs.readFileSync(EXTRA_PATH, 'utf8'));
    for (const n of extra.persons || []) {
      addPerson(n);
      const s = String(n).trim();
      if (s) extraPersons.add(s);
    }
    for (const f of extra.fragments || []) {
      if (Array.isArray(f) && f.length === 2 && f[0] && f[1]) {
        extraFragments.push([String(f[0]), String(f[1])]);
      }
    }
  } catch { /* 补充文件损坏时忽略 */ }
}

// 第一遍：课程 / 学校 / 账号（字段语义明确）。
// 实际结构：顶层 user + platforms.yuketang / platforms.chaoxing（各带 account 与 courses）
const platOf = (name) => state.platforms?.[name] || state[name] || null;
{
  const u = state.user;
  if (u) {
    if (u.name) addPerson(u.name);
    if (u.school) addSchool(u.school);
    if (u.schoolName) addSchool(u.schoolName);
    if (u.schoolNumber) addId(u.schoolNumber);
    if (u.userId != null) addId(u.userId);
    if (u.uid != null) addId(u.uid);
  }
}
for (const plat of ['yuketang', 'chaoxing']) {
  const p = platOf(plat);
  if (!p) continue;
  if (p.account) {
    if (p.account.name) addPerson(p.account.name);
    if (p.account.school) addSchool(p.account.school);
    if (p.account.schoolName) addSchool(p.account.schoolName);
    if (p.account.schoolNumber) addId(p.account.schoolNumber);
    if (p.account.uid != null) addId(p.account.uid);
    if (p.account.fid != null) addId(p.account.fid);
    if (p.account.user_id != null) addId(p.account.user_id);
    if (p.account.userId != null) addId(p.account.userId);
    if (p.account.commentUserId != null) addId(p.account.commentUserId);
    if (p.account.universityId != null) addId(p.account.universityId);
  }
  for (const c of p.courses || []) {
    if (c && c.name) addCourse(c.name);
    if (c && c.teacher) addPerson(c.teacher);
  }
}
const courseNames = new Set(courses.keys());

// 第二遍：全量遍历
const PERSON_KEY = /^(teacher|author|nickname|nickName|realName|userName|user_name|displayName)$/i;
const ID_KEY = /(id|uid|fid)$/i;
const ID_NUMBER_KEY = /^(universityId|university_id)$/i;
// 「用户样对象」的兄弟键信号：有这些键之一 + name 键 → name 是人名
const USER_SIBLING = ['user_id', 'userId', 'school_number', 'number', 'avatar', 'uid', 'fid', 'schoolNumber'];
// 「课程样对象」的兄弟键信号：有这些键之一 + name 键 → name 是课程名
const COURSE_SIBLING = ['courseId', 'classroomId', 'clazzid', 'cpi'];

function walk(node) {
  if (Array.isArray(node)) {
    for (const v of node) walk(v);
    return;
  }
  if (!node || typeof node !== 'object') return;
  // 用户样对象：name + 用户兄弟键 → 收集人名（评论作者、成员列表等）
  if (typeof node.name === 'string' && USER_SIBLING.some((k) => node[k] != null)) {
    addPerson(node.name);
  }
  // 课程样对象：name + 课程兄弟键 → 收集课程名
  if (typeof node.name === 'string' && COURSE_SIBLING.some((k) => node[k] != null)) {
    addCourse(node.name);
  }
  for (const [k, v] of Object.entries(node)) {
    collectEmbedded(k); // 键内数字串也收集（待办 key 形如 yt:discussion:33712808:12345678）
    if (typeof v === 'string') {
      if (/^(school|schoolName)$/i.test(k)) addSchool(v);
      else if (PERSON_KEY.test(k)) addPerson(v);
      if (ID_KEY.test(k) || ID_NUMBER_KEY.test(k)) addId(v);
      if (/^(course)?sign$/i.test(k)) addSignToken(v); // sign / courseSign 字段（雨课堂课程签名）
      collectEmbedded(v); // 所有字符串内的 6–12 位数字串一律边界收集（URL、待办 key、标题内嵌 ID 等）
      collectOpaque(v);   // 收集 hex token 与 URL 里的 sign= 签名
    } else if (typeof v === 'number') {
      if (ID_NUMBER_KEY.test(k)) addId(v);
      else if (ID_KEY.test(k) && String(v).length >= 4) addId(v);
      else if (/^\d{6,12}$/.test(String(v))) addId(v); // 裸数字 ID（章节 id、回复 id、评论 id 等数组元素/字段）
    }
    walk(v);
  }
}
walk(state);

// 学校 ID 真实值（用于 URL 定向替换）；它不做全局短词替换，避免误伤其它长数字
const realUniversityId = String(platOf('yuketang')?.account?.universityId ?? '').trim() || null;

// ---------------- 替换 ----------------
// 文本替换表：残片 → 学校 → 课程 → 人名（≥3 字，或用户显式补充的 2 字人名）。
// 全部合并后按真实词长度降序，保证「长词先换」，短残片不会截断已命中的长词。
const textReplacements = [];
for (const [real, fake] of extraFragments) textReplacements.push([real, fake]);
for (const s of schools) textReplacements.push([s, '示例大学']);
for (const [real, fake] of courses) textReplacements.push([real, fake]);
for (const [real, fake] of persons) {
  if (real.length >= 3 || extraPersons.has(real)) textReplacements.push([real, fake]);
}
textReplacements.sort((a, b) => b[0].length - a[0].length);

// ID 数字单独走「数字边界」替换：只替换完整数字，绝不截断时间戳等长数字中的偶然子串
const idReplacements = [...ids.entries()]
  .filter(([real]) => real !== realUniversityId && real.length >= 6)
  .sort((a, b) => b[0].length - a[0].length)
  .map(([real, fake]) => [new RegExp('(?<!\\d)' + real + '(?!\\d)', 'g'), fake]);

// 不透明 token 替换表：按真实 token 长度降序，整串精确替换（split/join），
// 防止某个 token 恰为另一 token 子串时被截断错换。
const hexReplacements = [...hexTokens.entries()].sort((a, b) => b[0].length - a[0].length);
const signReplacements = [...signTokens.entries()].sort((a, b) => b[0].length - a[0].length);

function replaceStr(s) {
  let out = String(s);
  // 不透明 token 最先替换：hex / sign 内部可能含数字，若先走数字边界替换会把 token
  // 局部改写、导致整串匹配失败；先整体换掉再处理其它词。
  for (const [real, fake] of hexReplacements) {
    if (!out.includes(real)) continue;
    out = out.split(real).join(fake);
  }
  for (const [real, fake] of signReplacements) {
    if (!out.includes(real)) continue;
    out = out.split(real).join(fake);
  }
  for (const [real, fake] of textReplacements) {
    if (!out.includes(real)) continue;
    out = out.split(real).join(fake);
  }
  for (const [re, fake] of idReplacements) out = out.replace(re, fake);
  if (realUniversityId) {
    out = out.split('university_id=' + realUniversityId).join('university_id=' + UNIVERSITY_FAKE);
    out = out.split('uv-id=' + realUniversityId).join('uv-id=' + UNIVERSITY_FAKE);
  }
  return out;
}

// 字段级精准替换：人名/课程名出现在结构化 name 类字段时（覆盖 2 字人名与课程字段）
function surgical(node, k, v) {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if ((PERSON_KEY.test(k) || k === 'name' || k === 'teacher') && persons.has(t) && /^[\u4e00-\u9fa5]{2,4}$/.test(t)) {
    return persons.get(t);
  }
  if (k === 'name' && courses.has(t)) return courses.get(t);
  return undefined;
}

function transform(node) {
  if (Array.isArray(node)) return node.map((v) => transform(v));
  if (typeof node === 'string') return replaceStr(node);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    const nk = replaceStr(k);
    if (typeof v === 'number' && ID_NUMBER_KEY.test(k)) { out[nk] = Number(UNIVERSITY_FAKE); continue; }
    // 数字字段兜底：只要值等于某个已收集 ID（不论 key 叫什么，如 cpi），一律替换
    if (typeof v === 'number' && ids.has(String(v))) { out[nk] = Number(ids.get(String(v))); continue; }
    // 字符串字段：ID 类 key 下的纯数字串（含 6 位以下的短 ID）直接换
    if (typeof v === 'string' && (ID_KEY.test(k) || ID_NUMBER_KEY.test(k)) && ids.has(v.trim())) { out[nk] = ids.get(v.trim()); continue; }
    const sv = surgical(node, k, v);
    if (sv !== undefined) { out[nk] = sv; continue; }
    out[nk] = transform(v);
  }
  return out;
}

const cleaned = transform(state);

// ---------------- 校验 ----------------
function countKeys(node) {
  if (Array.isArray(node)) return node.reduce((a, v) => a + countKeys(v), 0);
  if (!node || typeof node !== 'object') return 0;
  let n = Object.keys(node).length;
  for (const v of Object.values(node)) n += countKeys(v);
  return n;
}
const before = countKeys(state);
const after = countKeys(cleaned);

const outText = JSON.stringify(cleaned, null, 2);
const violations = [];
const snippet = (idx, len) => {
  const s = Math.max(0, idx - 18);
  return '…' + outText.slice(s, idx + len + 18).replace(/\s+/g, ' ') + '…';
};
// 文本词：裸子串校验（中文词无数字边界问题）
const checkText = (label, token) => {
  if (!token) return;
  const idx = outText.indexOf(String(token));
  if (idx >= 0) violations.push(label + ': ' + String(token).slice(0, 3) + '*** @ ' + snippet(idx, String(token).length));
};
// ID：数字边界校验——时间戳等长数字里的偶然子串不算残留（13 位以上时间戳被 (?<!\d)…(?!\d) 边界天然排除）
const checkId = (label, token) => {
  if (!token) return;
  const m = new RegExp('(?<!\\d)' + String(token) + '(?!\\d)').exec(outText);
  if (m) violations.push(label + ': ' + String(token).slice(0, 3) + '*** @ ' + snippet(m.index, m[0].length));
};
for (const s of schools) checkText('学校名残留', s);
for (const s of courseNames) checkText('课程名残留', s);
for (const s of persons.keys()) checkText('人名残留', s);
for (const s of ids.keys()) checkId('ID残留', s);
for (const [real] of extraFragments) checkText('残片残留', real);
for (const [real] of hexTokens) checkText('hex token 残留', real);
for (const [real] of signTokens) checkText('sign 残留', real);

// 兜底网：输出中不得有任何「非虚构段（40000000–40999999）的独立 6–12 位数字」。
// 凡是被收集到的真实 ID 都已被替换；此网专拦「未收集但应消失」的漏网数字
// （如标题里内嵌的他人学号、未进结构化字段的裸 ID）。13 位以上时间戳被边界排除。
for (const m of outText.matchAll(/(?<!\d)(\d{6,12})(?!\d)/g)) {
  const n = Number(m[1]);
  if (n >= 40000000 && n < 41000000) continue; // 虚构 ID 段
  violations.push('未覆盖数字串: ' + m[1] + ' @ ' + snippet(m.index, m[1].length));
}

if (before !== after) {
  console.error('键数量不一致：输入 ' + before + ' / 输出 ' + after + '，中止写入。');
  process.exit(1);
}
if (violations.length) {
  console.error('校验发现残留，中止写入：');
  for (const v of violations.slice(0, 30)) console.error('  - ' + v);
  process.exit(1);
}

// ---------------- 写出 ----------------
const collectedAt = (text.match(/export const SEED_COLLECTED_AT = (\d+);/) || [0, '0'])[1];
const header = [
  '// 本文件由 tools/build-seed.mjs 生成、并经 tools/sanitize-seed.mjs 脱敏。',
  '// ' + SANITIZE_TAG + '：以下均为虚构演示数据（姓名/学校/课程/平台 ID），仅用于首次安装时预览界面；',
  '// 点「同步数据」后会替换为平台上的真实数据。',
  '',
  'export const SEED_COLLECTED_AT = ' + collectedAt + ';',
  '',
].join('\n');

fs.writeFileSync(SEED_PATH, header + MARKER + outText + ';\n', 'utf8');

console.log('脱敏完成：');
console.log('  人名 ' + persons.size + ' 个（全局替换 ' + [...persons.keys()].filter((r) => r.length >= 3 || extraPersons.has(r)).length + ' 个）、课程 ' + courses.size + ' 门、学校词 ' + schools.size + ' 个、残片 ' + extraFragments.length + ' 个、ID ' + ids.size + ' 个、hex token ' + hexTokens.size + ' 个、sign ' + signTokens.size + ' 个');
console.log('  键数量 ' + before + ' -> ' + after + '（一致）');
console.log('  学校 ID -> ' + UNIVERSITY_FAKE + '（URL 参数与字段定向替换）');
console.log('  已写入 ' + path.relative(ROOT, SEED_PATH));

// --show-map：打印完整映射供人工复核（确认启发式没有把内容词误当人名）
if (process.argv.includes('--show-map')) {
  console.log('--- 人名映射 ---');
  for (const [real, fake] of [...persons].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
    console.log('  ' + real + ' -> ' + fake + (real.length >= 3 || extraPersons.has(real) ? '' : '（仅字段级）'));
  }
  const shortIds = [...ids.keys()].filter((s) => s.length < 6).sort();
  if (shortIds.length) {
    console.log('--- 短 ID（<6 位：仅字段级/定向替换，不进全局表）---');
    for (const s of shortIds) console.log('  ' + s + ' -> ' + ids.get(s));
  }
}
