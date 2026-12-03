'use strict';

// AI 解析管道的协议测试：校验、清洗、信封容错、自纠、去重、并发上限。
// 模型调用通过注入的 request 替换为确定性函数，不联网、不依赖真实 provider。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeInput, normalizeEnvelope, validateCourses, dedupeCourses, parseTimetable, mapLimit, byteLength
} = require('../src/edu-ai');

const LIMITS = { maxWeek: 20, sectionCount: 12 };
const course = (patch = {}) => ({
  courseName: '高等数学', teacher: '张老师', location: 'A101', dayIndex: 0,
  sections: { start: 1, end: 2 }, weeks: [{ start: 1, end: 16 }], ...patch
});

/** 构造一个按队列返回固定内容的假 request，同时记录调用次数。
 *  队列元素可以是：完整上游响应（含 choices 键，用于测截断等异常）、
 *  模型内容对象/字符串（自动包装成正常响应）、函数、或 Error。 */
function fakeAi(responses) {
  const calls = [];
  const request = async (url, options, timeout) => {
    calls.push({ url, options, timeout });
    const next = responses.shift();
    if (typeof next === 'function') return next(calls.length);
    if (next instanceof Error) throw next;
    if (next && typeof next === 'object' && Array.isArray(next.choices)) return next;
    const content = typeof next === 'string' ? next : JSON.stringify(next);
    return { choices: [{ finish_reason: 'stop', message: { content } }] };
  };
  return { request, calls };
}

const settings = (request) => ({
  configured: true, baseUrl: 'https://example.invalid/v1', apiKey: 'test-key', model: 'test-model',
  timeoutMs: 60000, maxInputBytes: 256 * 1024, request
});

test('sanitizeInput 去除 NUL 与零宽字符并统一换行', () => {
  assert.equal(sanitizeInput('甲\u0000乙'), '甲乙');
  assert.equal(sanitizeInput('甲\u200b乙\ufeff丙'), '甲乙丙');
  assert.equal(sanitizeInput('甲\r\n乙\r丙'), '甲\n乙\n丙');
  assert.equal(sanitizeInput('  甲  \n'), '甲');
  // 制表符与换行是课表结构的一部分，必须保留
  assert.equal(sanitizeInput('甲\t乙'), '甲\t乙');
});

test('byteLength 按 UTF-8 计长', () => {
  assert.equal(byteLength('abc'), 3);
  assert.equal(byteLength('中文'), 6);
});

test('normalizeEnvelope 兼容纯文本、单 content 与多候选', () => {
  const plain = normalizeEnvelope('高等数学\n张老师');
  assert.equal(plain.length, 1);
  assert.equal(plain[0].kind, 'unknown');
  assert.equal(plain[0].dayIndex, null);

  const wrapped = normalizeEnvelope(JSON.stringify({ content: '高等数学' }));
  assert.equal(wrapped.length, 1);

  const multi = normalizeEnvelope(JSON.stringify({
    parts: [{ kind: 'text', dayIndex: 0, content: '甲' }, { kind: 'text', dayIndex: 1, content: '乙' }]
  }));
  assert.equal(multi.length, 2);
  assert.equal(multi[1].dayIndex, 1);

  assert.throws(() => normalizeEnvelope('   '), /不能为空/);
  assert.throws(() => normalizeEnvelope(JSON.stringify({ parts: [] })), /为空/);
  assert.throws(() => normalizeEnvelope(JSON.stringify({ parts: Array.from({ length: 8 }, () => ({ content: 'x' })) })), /最多 7 段/);
  assert.throws(() => normalizeEnvelope(JSON.stringify({ parts: [{ dayIndex: 9, content: 'x' }] })), /dayIndex/);
});

test('validateCourses 接受合法记录并展开周次', () => {
  const result = validateCourses({ courses: [course()] }, LIMITS);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].weeks, Array.from({ length: 16 }, (_, i) => i + 1));
  assert.equal(result[0].startSection, 1);
  assert.equal(result[0].endSection, 2);
  // 空数组不是错误，交由上层判定为「未识别到课程」
  assert.deepEqual(validateCourses({ courses: [] }, LIMITS), []);
});

test('validateCourses 任一记录无效即整批失败', () => {
  const cases = [
    [{ courseName: '' }, /courseName/],
    [{ dayIndex: 7 }, /dayIndex/],
    [{ sections: { start: 3, end: 1 } }, /1 ≤ start ≤ end/],
    [{ weeks: [] }, /非空周次段/],
    [{ weeks: [{ start: 1, end: 53 }] }, /超出第 1 至 52 周/],
    [{ weeks: [{ start: 1, end: 16, mode: 'odd' }] }, /含不支持的标记/],
    [{ sections: { start: 1, end: 14 } }, /超出本地时间模板/],
    [{ weeks: [{ start: 1, end: 21 }] }, /超出本地学期总周数/]
  ];
  for (const [patch, pattern] of cases) {
    assert.throws(() => validateCourses({ courses: [course(patch)] }, LIMITS), pattern, JSON.stringify(patch));
  }
  // 第二条无效时，第一条也不能被返回
  assert.throws(() => validateCourses({ courses: [course(), course({ dayIndex: 9 })] }, LIMITS), /第2条/);
});

test('validateCourses 拒绝非协议结构', () => {
  assert.throws(() => validateCourses(null, LIMITS), /课程对象/);
  assert.throws(() => validateCourses({}, LIMITS), /课程数组/);
  assert.throws(() => validateCourses([], LIMITS), /课程对象/);
  assert.throws(() => validateCourses({ courses: ['x'] }, LIMITS), /必须是课程对象/);
});

test('dedupeCourses 合并完全重复的记录但不合并不同周次', () => {
  const base = { courseName: '甲', teacher: '乙', location: '丙', dayIndex: 0, startSection: 1, endSection: 2, weeks: [1, 2] };
  const merged = dedupeCourses([base, { ...base }, { ...base, weeks: [1, 3] }, { ...base, startSection: 3, endSection: 4 }]);
  assert.equal(merged.courses.length, 3);
  assert.equal(merged.merged, 1);
});

test('mapLimit 控制并发且保持顺序', async () => {
  let active = 0;
  let peak = 0;
  const result = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 3, '并发峰值 ' + peak + ' 不应超过 3');
});

test('parseTimetable 单段成功并返回去重结果', async () => {
  const { request, calls } = fakeAi([{ courses: [course(), course()] }]);
  const result = await parseTimetable('高等数学\n1-16周', settings(request), LIMITS);
  assert.equal(result.courses.length, 1);
  assert.equal(result.attempts, 1);
  assert.equal(calls.length, 1);
  assert.ok(result.notices.some((n) => /合并 1 条/.test(n)));
});

test('parseTimetable 校验失败时携错误自纠一次', async () => {
  const { request, calls } = fakeAi([
    { courses: [course({ weeks: [{ start: 1, end: 16, mode: 'odd' }] })] },
    { courses: [course()] }
  ]);
  const result = await parseTimetable('高等数学', settings(request), LIMITS);
  assert.equal(calls.length, 2, '应发生一次自纠调用');
  assert.equal(result.courses.length, 1);
  // 自纠请求必须携带具体错误，而不是盲目重试
  const repairMessages = JSON.parse(calls[1].options.body).messages;
  assert.ok(repairMessages.some((m) => /不支持的标记|含不支持/.test(m.content)), '自纠提示应包含真实校验错误');
});

test('parseTimetable 自纠后仍失败则整批拒绝', async () => {
  const bad = { courses: [course({ dayIndex: 9 })] };
  const { request, calls } = fakeAi([bad, bad]);
  await assert.rejects(() => parseTimetable('高等数学', settings(request), LIMITS), /dayIndex/);
  assert.equal(calls.length, 2, '自纠只做一次，不能无限重试');
});

test('parseTimetable 拒绝不完整输出与截断标记', async () => {
  const truncated = fakeAi([{ choices: [{ finish_reason: 'length', message: { content: '{"courses":[]}' } }] }]);
  await assert.rejects(() => parseTimetable('x', settings(truncated.request), LIMITS), /未正常结束|截断/);

  const badJson = fakeAi(['这不是 JSON']);
  await assert.rejects(() => parseTimetable('x', settings(badJson.request), LIMITS), /完整纯 JSON/);

  const flagged = fakeAi([{ truncated: true, courses: [course()] }]);
  await assert.rejects(() => parseTimetable('x', settings(flagged.request), LIMITS), /输出被截断/);
});

test('parseTimetable 无课程时明确失败而不是返回空成功', async () => {
  const { request } = fakeAi([{ courses: [], notices: ['当前页面是考试安排，不是学期课表'] }]);
  await assert.rejects(() => parseTimetable('x', settings(request), LIMITS), /未识别到课程/);
});

test('parseTimetable 多段分片合并结果', async () => {
  const { request, calls } = fakeAi([
    { courses: [course({ dayIndex: 0 })] },
    { courses: [course({ dayIndex: 1 })] }
  ]);
  const raw = JSON.stringify({ parts: [
    { kind: 'text', dayIndex: 0, content: '星期一内容' },
    { kind: 'text', dayIndex: 1, content: '星期二内容' }
  ] });
  const result = await parseTimetable(raw, settings(request), LIMITS);
  assert.equal(calls.length, 2);
  assert.equal(result.courses.length, 2);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.courses.map((c) => c.dayIndex).sort(), [0, 1]);
});

test('parseTimetable 任一分片失败则整批失败', async () => {
  const { request } = fakeAi([
    { courses: [course({ dayIndex: 0 })] },
    new Error('模拟上游失败')
  ]);
  const raw = JSON.stringify({ parts: [
    { kind: 'text', dayIndex: 0, content: '甲' },
    { kind: 'text', dayIndex: 1, content: '乙' }
  ] });
  await assert.rejects(() => parseTimetable(raw, settings(request), LIMITS), /模拟上游失败/);
});

/*
 * 出口形态回归测试。
 *
 * 内部校验用的是扁平 startSection/endSection + 显式周次集合，但客户端
 * （CloudPayload.kt / AiCourseCodec.ets）只认 sections:{start,end} 与
 * weeks:[{start,end}]。曾经因为直接返回内部结构，真实链路解析成功却被客户端
 * 整批拒绝，这类退化必须由测试锁死。
 */
test('parseTimetable 出口是客户端协议形态而不是内部结构', async () => {
  const { request } = fakeAi([
    { courses: [course({ weeks: [{ start: 1, end: 3 }, { start: 5, end: 5 }] })] }
  ]);
  const result = await parseTimetable('高等数学', settings(request), LIMITS);
  const [first] = result.courses;

  assert.deepEqual(first.sections, { start: 1, end: 2 });
  assert.equal('startSection' in first, false, '不得泄漏内部扁平字段 startSection');
  assert.equal('endSection' in first, false, '不得泄漏内部扁平字段 endSection');

  // 周次必须是对象段，不是裸数字，且不连续段不被合并。
  assert.deepEqual(first.weeks, [{ start: 1, end: 3 }, { start: 5, end: 5 }]);
  for (const range of first.weeks) {
    assert.equal(typeof range, 'object');
    assert.equal(Number.isInteger(range.start), true);
    assert.equal(Number.isInteger(range.end), true);
  }
});

test('parseTimetable 相邻周次被压缩成单一连续段', async () => {
  // 模型给出逐周枚举时，出口应压成 [{start:1,end:4}] 而不是四条记录。
  const { request } = fakeAi([
    { courses: [course({ weeks: [{ start: 1, end: 1 }, { start: 2, end: 2 }, { start: 3, end: 3 }, { start: 4, end: 4 }] })] }
  ]);
  const result = await parseTimetable('高等数学', settings(request), LIMITS);
  assert.deepEqual(result.courses[0].weeks, [{ start: 1, end: 4 }]);
});

test('parseTimetable 单双周展开后仍压成合法周段', async () => {
  // 1-7 单周 → 1,3,5,7，应压成四段单周而非含偶数的连续段。
  const { request } = fakeAi([
    { courses: [course({ weeks: [{ start: 1, end: 1 }, { start: 3, end: 3 }, { start: 5, end: 5 }, { start: 7, end: 7 }] })] }
  ]);
  const result = await parseTimetable('高等数学', settings(request), LIMITS);
  assert.deepEqual(result.courses[0].weeks, [
    { start: 1, end: 1 }, { start: 3, end: 3 }, { start: 5, end: 5 }, { start: 7, end: 7 }
  ]);
});

