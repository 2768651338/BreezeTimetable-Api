'use strict';

// 教务课表 AI 自主解析：自主判定课表、周次、单双周；服务端整批校验、有界自纠、超限分片。
// 只调用服务端配置的模型，不接触教务会话，不落盘原文。

const { HttpError } = require('./http');
const { toProtocolCourse } = require('./edu-parse');

const WEEK_MAX = 52;
const PART_LIMIT = 7;
const PART_CONCURRENCY = 3;
const DEFAULT_PART_TIMEOUT_MS = 40_000;
const TOTAL_TIMEOUT_MS = 120_000;
const MODEL_RETRY_LIMIT = 2;
const MODEL_RETRY_BASE_MS = 250;

const SYSTEM_PROMPT = [
  '你是教务课表结构化解析器。输入是某个高校教务系统当前学期课表的可见内容，',
  '可能是一张二维课表（HTML 表格或纯文本），也可能是若干按星期切分的片段。',
  '只做信息提取，禁止推测、补全或编造任何信息。',
  '不得把表头、星期标题、节次标题或学生信息当作课程；不得根据相邻行、常见课表格式或课程名称推断缺失的星期、节次、周次、教师或地点。',
  '',
  '输出严格 JSON：{"courses":[...],"notices":["..."]}',
  '每条课程字段：',
  '  courseName  课程名，非空字符串',
  '  teacher     教师，未知填 ""',
  '  location    地点，未知填 ""',
  '  dayIndex    0=周一 … 6=周日',
  '  sections    {"start":起始节,"end":结束节}，节次从 1 开始，必须是课表上真实节次',
  '  weeks       非空数组，元素 {"start":起,"end":止}，必须展开为显式连续周段',
  '',
  '周次必须展开：单周写 {"start":1,"end":15} 的全部奇数段，不得写 "单周" 或留空；',
  '若原文是 1-16周(单)，应输出 1-1、3-3、5-5… 这样的显式段或等价合并段，不得包含偶数周。',
  '除 start/end 之外不得在 weeks 元素里添加任何键。',
  '',
  '一节课跨多个节次输出一条记录；同一课程不同周次范围可拆成多条，但不得重复。',
  '只注明周次、没有明确星期和节次的安排，不得猜测位置，放入 notices。',
  '输入含多张表时只解析当前学期的二维课表，其余在 notices 说明已忽略。',
  '若确实无法识别任何课程，courses 输出空数组并在 notices 说明原因。'
].join('\n');

/** 按 UTF-8 字节计长，供统一上限比较。 */
function byteLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

/** 去除 NUL 与零宽字符，规整换行；保留表格结构与可见空白。 */
function sanitizeInput(value) {
  return String(value)
    .replace(/\u0000/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * 请求体容错：兼容 JSON 信封与旧客户端直接提交的纯文本。
 * 返回候选片段数组，每项 {kind, dayIndex|null, content}。
 */
function normalizeEnvelope(raw) {
  const source = sanitizeInput(raw);
  if (!source) throw new HttpError(400, '课表内容不能为空');
  let envelope = null;
  if (source.startsWith('{')) {
    try { envelope = JSON.parse(source); } catch { envelope = null; }
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return [{ kind: 'unknown', dayIndex: null, content: source }];
  }
  const candidates = Array.isArray(envelope.candidates) ? envelope.candidates
    : Array.isArray(envelope.parts) ? envelope.parts : null;
  if (!candidates) {
    const single = typeof envelope.content === 'string' ? envelope.content : source;
    return [{ kind: 'unknown', dayIndex: null, content: sanitizeInput(single) }];
  }
  if (!candidates.length) throw new HttpError(400, '课表候选内容为空');
  if (candidates.length > PART_LIMIT) throw new HttpError(400, `课表分片最多 ${PART_LIMIT} 段`);
  return candidates.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, `第${index + 1}个候选格式无效`);
    const content = sanitizeInput(typeof item.content === 'string' ? item.content : '');
    if (!content) throw new HttpError(400, `第${index + 1}个候选内容为空`);
    const dayIndex = item.dayIndex === undefined || item.dayIndex === null ? null : item.dayIndex;
    if (dayIndex !== null && (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex > 6)) {
      throw new HttpError(400, `第${index + 1}个候选 dayIndex 无效`);
    }
    const kind = ['html', 'grid', 'text', 'unknown'].includes(item.kind) ? item.kind : 'unknown';
    return { kind, dayIndex, content };
  });
}

function badCourse(index, field, reason) {
  return new HttpError(422, `第${index + 1}条课程的 ${field} ${reason}；本批未导入`);
}

/**
 * 服务端权威校验。规则与客户端单一校验门保持一致，任何一条无效即整批失败。
 * limits: {maxWeek, sectionCount} 来自客户端本地设置，用于提前发现必然保存失败的超界。
 */
function validateCourses(payload, limits = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(502, 'AI 未返回约定的课程对象');
  const list = payload.courses;
  if (!Array.isArray(list)) throw new HttpError(502, 'AI 未返回课程数组，本批未导入');
  if (!list.length) return [];
  const maxWeek = Number.isInteger(limits.maxWeek) ? limits.maxWeek : WEEK_MAX;
  const sectionCount = Number.isInteger(limits.sectionCount) && limits.sectionCount > 0 ? limits.sectionCount : null;
  return list.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw badCourse(index, 'record', '必须是课程对象');
    const name = typeof item.courseName === 'string' ? item.courseName.trim() : '';
    if (!name) throw badCourse(index, 'courseName', '必须是非空字符串');
    const teacher = typeof item.teacher === 'string' ? item.teacher.trim() : '';
    const location = typeof item.location === 'string' ? item.location.trim() : '';
    const day = item.dayIndex;
    if (!Number.isInteger(day) || day < 0 || day > 6) throw badCourse(index, 'dayIndex', '必须是 0 至 6 的整数');
    const sections = item.sections;
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) throw badCourse(index, 'sections', '必须明确提供起止节次');
    const start = sections.start;
    const end = sections.end;
    if (!Number.isInteger(start) || !Number.isInteger(end)) throw badCourse(index, 'sections', '起止节次必须是整数');
    if (start < 1 || end < start) throw badCourse(index, 'sections', '必须满足 1 ≤ start ≤ end');
    if (sectionCount !== null && end > sectionCount) {
      throw new HttpError(422, `第${index + 1}条课程节次超出本地时间模板（共 ${sectionCount} 节）；本批未导入，请在大纲或时间模板中增加节次后重试`);
    }
    const ranges = item.weeks;
    if (!Array.isArray(ranges) || !ranges.length) throw badCourse(index, 'weeks', '必须是非空周次段数组');
    const weeks = new Set();
    ranges.forEach((range, rangeIndex) => {
      const field = `weeks[${rangeIndex + 1}]`;
      if (!range || typeof range !== 'object' || Array.isArray(range)) throw badCourse(index, field, '必须是起止周次对象');
      // 只允许 start/end，单双周或步长标记一律拒绝，避免被当成全部周次。
      const extra = Object.keys(range).filter((key) => key !== 'start' && key !== 'end');
      if (extra.length) throw badCourse(index, field, `含不支持的标记 ${extra.join(',')}`);
      const first = range.start;
      const last = range.end;
      if (!Number.isInteger(first) || !Number.isInteger(last)) throw badCourse(index, field, '起止周次必须是整数');
      if (first < 1 || last < first) throw badCourse(index, field, '必须满足 1 ≤ start ≤ end');
      if (last > WEEK_MAX) throw badCourse(index, field, `超出第 1 至 ${WEEK_MAX} 周支持范围`);
      if (last > maxWeek) {
        throw new HttpError(422, `第${index + 1}条课程周次超出本地学期总周数（当前 ${maxWeek} 周）；本批未导入，请在学期设置中把总周数调到 ${last} 周或以上后重试`);
      }
      for (let week = first; week <= last; week++) weeks.add(week);
    });
    return { courseName: name, teacher, location, dayIndex: day, startSection: start, endSection: end, weeks: [...weeks].sort((a, b) => a - b) };
  });
}

/** 合并完全重复的记录，返回 {courses, merged}。不合并不同周次的记录。 */
function dedupeCourses(courses) {
  const seen = new Map();
  const result = [];
  for (const course of courses) {
    const key = [course.courseName, course.teacher, course.location, course.dayIndex, course.startSection, course.endSection, course.weeks.join(',')].join('\u0001');
    if (seen.has(key)) continue;
    seen.set(key, true);
    result.push(course);
  }
  return { courses: result, merged: courses.length - result.length };
}

function isCompleteChoice(choice) {
  if (!choice || typeof choice !== 'object') return false;
  if (typeof choice.finish_reason === 'string' && choice.finish_reason !== 'stop') return false;
  return typeof choice.message?.content === 'string' && Boolean(choice.message.content.trim());
}

function parseModelJson(content, label) {
  const text = content.trim();
  let value;
  try { value = JSON.parse(text); } catch {
    throw new HttpError(502, `${label}未返回完整纯 JSON，本批未导入`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(502, `${label}返回结构无效`);
  if (value.truncated === true) throw new HttpError(502, `${label}输出被截断，本批未导入`);
  return value;
}

async function chat(messages, settings, signal) {
  const base = String(settings.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  let body;
  for (let attempt = 0; attempt <= MODEL_RETRY_LIMIT; attempt += 1) {
    signal.throwIfAborted();
    try {
      body = await settings.request(`${base}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: settings.model, temperature: 0, response_format: { type: 'json_object' }, messages }), signal
      }, settings.timeoutMs ?? DEFAULT_PART_TIMEOUT_MS);
      break;
    } catch (error) {
      const transient = error?.name === 'TimeoutError' || error instanceof TypeError || error?.status === 429 || error?.status >= 500;
      if (!transient || attempt === MODEL_RETRY_LIMIT) {
        if (error?.name === 'TimeoutError') throw new HttpError(504, 'AI 模型响应超时，未导入课程，请稍后重试');
        if (error instanceof TypeError) throw new HttpError(502, '暂时无法连接 AI 模型，未导入课程，请稍后重试');
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, MODEL_RETRY_BASE_MS * 2 ** attempt));
    }
  }
  const choice = body?.choices?.[0];
  if (!isCompleteChoice(choice)) {
    if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason !== 'stop') {
      throw new HttpError(502, `AI 输出未正常结束（${choice.finish_reason}），本批未导入`);
    }
    throw new HttpError(502, 'AI 未返回有效内容');
  }
  return chooseContent(choice.message.content, body, 'AI');
}

/** 部分兼容服务把 content 包成数组，这里统一取文本，避免误判为空。 */
function chooseContent(content, body, label) {
  if (typeof content === 'string' && content.trim()) return content;
  const parts = Array.isArray(content) ? content : [];
  const joined = parts.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
  if (joined.trim()) return joined;
  if (!body) throw new HttpError(502, `${label} 未返回有效内容`);
  throw new HttpError(502, 'AI 未返回有效内容');
}

const REPAIR_HINT = (error) => [
  '上一次输出未通过校验，必须修正后仅重新输出完整 JSON：',
  error.message,
  '注意：weeks 元素只允许 start 与 end；节次与星期必须来自课表真实位置；不得编造。'
].join('\n');

function redactStudentFields(content) {
  // 兼容旧入口传来的 CRLF 和 CR 行尾，保留其他行的内容与换行。
  return content.replace(/^[^\S\r\n]*(?:学生姓名|学生学号|学号)[^\S\r\n]*[:：][^\S\r\n]*\S[^\r\n]*$/gm, '');
}

/** 单次解析：首轮 + 最多一次有界自纠（仍整批成败）。 */
async function parseOne(part, settings, limits, signal) {
  const label = part.dayIndex === null ? '' : `星期${'一二三四五六日'[part.dayIndex]}`;
  const contentForModel = redactStudentFields(part.content);
  const userContent = part.dayIndex === null
    ? contentForModel
    : `以下是同一学期课表中「星期${'一二三四五六日'[part.dayIndex]}」一列的内容，只解析这一天的课程，dayIndex 固定为 ${part.dayIndex}。\n\n${contentForModel}`;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userContent }
  ];
  const content = await chat(messages, settings, signal);
  const payload = parseModelJson(content, label || 'AI');
  try {
    return { courses: validateCourses(payload, limits), notices: noticesOf(payload) };
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 422) throw error;
    const repair = [
      ...messages,
      { role: 'assistant', content },
      { role: 'user', content: REPAIR_HINT(error) }
    ];
    const repaired = await chat(repair, settings, signal);
    const repairedPayload = parseModelJson(repaired, label || 'AI');
    return { courses: validateCourses(repairedPayload, limits), notices: noticesOf(repairedPayload) };
  }
}

function noticesOf(payload) {
  const list = Array.isArray(payload?.notices) ? payload.notices : [];
  return list.filter((item) => typeof item === 'string' && item.trim()).slice(0, 20).map((item) => item.trim().slice(0, 300));
}

/** 有界并发映射，避免第三方瞬时压力与服务端内存峰值。 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  let failed = false;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = cursor;
      if (index >= items.length) return;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  try {
    await Promise.all(runners);
  } catch (error) {
    await Promise.allSettled(runners);
    throw error;
  }
  return results;
}

/**
 * 主编排：候选片段 → 解析 → 校验 → 去重。
 * 分片仅在候选多于一段时启用；默认单段，不承担并发复杂度。
 */
async function parseTimetable(raw, settings, limits = {}, shutdownSignal) {
  const parts = normalizeEnvelope(raw);
  const started = Date.now();
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const controller = new AbortController();
  const signal = AbortSignal.any(shutdownSignal
    ? [controller.signal, deadline, shutdownSignal]
    : [controller.signal, deadline]);
  try {
    const results = await mapLimit(parts, PART_CONCURRENCY, async (part) => {
      try {
        return await parseOne(part, settings, limits, signal);
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    });
    signal.throwIfAborted();
    const all = [];
    const notices = [];
    for (const result of results) {
      all.push(...result.courses);
      notices.push(...result.notices);
    }
    const { courses, merged } = dedupeCourses(all);
    if (merged > 0) notices.unshift(`已合并 ${merged} 条完全重复的课程记录`);
    if (!courses.length) {
      throw new HttpError(422, notices.length ? `未识别到课程：${notices[0]}` : '未识别到课程，请打开当前学期课表后重试');
    }
    // 内部用扁平 startSection/endSection + 显式周次集合便于校验，
    // 出口必须转成客户端协议 sections:{start,end} 与 weeks:[{start,end}]。
    const protocolCourses = courses.map(toProtocolCourse);
    return { courses: protocolCourses, notices, attempts: parts.length, durationMs: Date.now() - started };
  } catch (error) {
    if (deadline.aborted) error = new HttpError(504, 'AI 解析超过等待时限，未导入课程，请稍后重试');
    // 让调用方能在失败审计里记录真实段数，而不是占位值。
    if (error && typeof error === 'object') error.parts = parts.length;
    throw error;
  }
}

module.exports = {
  WEEK_MAX, PART_LIMIT, SYSTEM_PROMPT,
  sanitizeInput, redactStudentFields, normalizeEnvelope, validateCourses, dedupeCourses, parseTimetable, mapLimit, byteLength
};
