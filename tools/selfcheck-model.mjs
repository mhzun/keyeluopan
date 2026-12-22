// 临时自检脚本：模型层逻辑回归（运行后可删除）
import { SEED_STATE } from '../extension/data/seed.js';
import { buildTodos, computeStats, courseSummary, todoActionLabel, hasActionHint, isDefaultDeadline } from '../extension/lib/model.js';

const base = { ...SEED_STATE, ignored: [] };
const a = computeStats(base);
console.log('baseline', { total: a.officialTotal, done: a.officialDone, pending: a.officialPending, rate: a.officialRate });

// 逐个忽略官方待办，检查分母递减且不出现 NaN
for (const t of a.officialTodos) {
  const s = computeStats({ ...base, ignored: [{ key: t.key, at: Date.now() }] });
  if (Number.isNaN(s.officialTotal) || Number.isNaN(s.officialRate)) throw new Error('NaN for ' + t.key);
  if (s.officialTotal !== a.officialTotal - 1) throw new Error('total mismatch ' + t.key + ' ' + s.officialTotal);
}
console.log('ignore-one ok');

// 全部忽略
const allKeys = a.officialTodos.map((t) => ({ key: t.key, at: Date.now() }));
const s = computeStats({ ...base, ignored: allKeys });
console.log('ignore-all', { total: s.officialTotal, pending: s.officialPending, rate: s.officialRate, ignored: s.ignoredCount });
if (s.officialPending !== 0) throw new Error('pending should be 0');

// 忽略 + 课堂/公告
const ck = a.classroomTodos[0] ? a.classroomTodos[0].key : null;
const ak = a.announcementTodos[0] ? a.announcementTodos[0].key : null;
const s2 = computeStats({ ...base, ignored: [...allKeys, ...(ck ? [{ key: ck, at: 1 }] : []), ...(ak ? [{ key: ak, at: 1 }] : [])] });
console.log('ignore-classroom-ann', { classroomMissed: s2.classrooms.missed, annHints: s2.announcements.hints });

// buildTodos ignored 结构
const bt = buildTodos({ ...base, ignored: [{ key: a.officialTodos[0].key, at: 123 }] });
console.log('buildTodos', { official: bt.official.length, ignored: bt.ignored.length, ignoredAt: bt.ignored[0] && bt.ignored[0].ignoredAt });
if (!bt.ignored[0] || bt.ignored[0].ignoredAt !== 123) throw new Error('ignoredAt missing');

// 空 state 不崩
const empty = computeStats({});
console.log('empty', { total: empty.officialTotal, rate: empty.officialRate });

// courseSummary 双平台
const ytc = SEED_STATE.platforms.yuketang.courses[0];
 const cxc = SEED_STATE.platforms.chaoxing.courses[0];
console.log('summaryYt', courseSummary(ytc).assignmentsTotal, 'summaryCx', courseSummary(cxc).worksTotal);

// todoActionLabel
console.log('labels', ['assignment', 'discussion', 'classroom', 'announcement'].map((c) => todoActionLabel({ category: c, platform: c === 'x' ? 'chaoxing' : 'yuketang' })));
console.log('labelsCx', ['assignment', 'discussion'].map((c) => todoActionLabel({ category: c, platform: 'chaoxing' })));

// 默认截止时间判定
console.log('defaultDeadline', isDefaultDeadline(1801411199000), isDefaultDeadline(1796432400000));
console.log('hint', hasActionHint('请上传作业'), hasActionHint('今天天气不错'));
console.log('ALL OK');