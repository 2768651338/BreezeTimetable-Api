'use strict';

// 强智（qz-weeklyTable）与青果（#mytable）教务课表的服务端确定性解析。
// 只解析客户端 WebView 已采集并净化过的二维课表，不获取、不保存任何登录凭据。
// 任何不确定的课程一律整批拒绝，不做近似推断。

const { HttpError } = require('./http');

const WEEKDAYS = { '星期一': 0, '星期二': 1, '星期三': 2, '星期四': 3, '星期五': 4, '星期六': 5, '星期日': 6, '星期天': 6 };

/**
 * 统一输出既有课程协议：{courseName, teacher, location, dayIndex, sections:{start,end}, weeks:[{start,end}]}。
 * 客户端 CloudPayload.parseEduCourses 与 AiCourseCodec 都按该结构校验，服务端不得自创扁平字段。
 */
function toProtocolCourse(course) {
  return {
    courseName: course.courseName,
    teacher: course.teacher,
    location: course.location,
    dayIndex: course.dayIndex,
    sections: { start: course.startSection, end: course.endSection },
    weeks: toWeekRanges(course.weeks)
  };
}

/** 把显式周次集合压缩成连续周段，供协议 weeks:[{start,end}] 使用。 */
function toWeekRanges(weeks) {
  const sorted = [...new Set(weeks)].sort((a, b) => a - b);
  const ranges = [];
  for (const week of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && week === last.end + 1) last.end = week;
    else ranges.push({ start: week, end: week });
  }
  return ranges;
}

/** 去掉标签与实体，折叠空白，用于读单元格文本。 */
function cellText(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t\u00a0]+/g, ' ')
    .trim();
}

/** 提取所有 <td ...>...</td>，带 rowspan/colspan 与内部 HTML。 */
function eachCell(rowHtml) {
  const cells = [];
  const re = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
  let match;
  while ((match = re.exec(rowHtml)) !== null) {
    const attrs = match[1];
    const rowSpan = Number((attrs.match(/rowspan\s*=\s*["']?(\d+)/i) || [])[1] || 1);
    const colSpan = Number((attrs.match(/colspan\s*=\s*["']?(\d+)/i) || [])[1] || 1);
    cells.push({ rowSpan: rowSpan > 0 ? rowSpan : 1, colSpan: colSpan > 0 ? colSpan : 1, html: match[2] });
  }
  return cells;
}

function eachRow(tableHtml) {
  const rows = [];
  const re = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let match;
  while ((match = re.exec(tableHtml)) !== null) rows.push(match[1]);
  return rows;
}

/**
 * 把带 rowspan 的表格展开成网格，返回 grid[row][col] = 单元格 HTML。
 * 用于把「跨行合并的大节」正确映射到真实节次与星期列。
 */
function expandGrid(rows) {
  const grid = [];
  const pending = [];
  rows.forEach((rowHtml, rowIndex) => {
    grid[rowIndex] = grid[rowIndex] || [];
    const cells = eachCell(rowHtml);
    let col = 0;
    let cellIndex = 0;
    while (cellIndex < cells.length || pending.some((p) => p.row === rowIndex)) {
      const carried = pending.find((p) => p.row === rowIndex && p.col === col);
      if (carried) {
        grid[rowIndex][col] = carried.html;
        carried.consumed += 1;
        if (carried.consumed >= carried.span) {
          const index = pending.indexOf(carried);
          if (index >= 0) pending.splice(index, 1);
        }
        col += 1;
        continue;
      }
      if (cellIndex >= cells.length) break;
      const cell = cells[cellIndex];
      cellIndex += 1;
      for (let c = 0; c < cell.colSpan; c++) {
        grid[rowIndex][col] = cell.html;
        if (cell.rowSpan > 1) pending.push({ row: rowIndex + 1, col, html: cell.html, span: cell.rowSpan, consumed: 1 });
        col += 1;
      }
    }
  });
  return grid;
}

/** 解析「1-10周[1-3节]」「11周[3节]」「1-16周(单)[1-2节]」「1-15周(双)」等。 */
function parseSchedule(text) {
  const weeks = [];
  let oddOnly = false;
  let evenOnly = false;
  let sections = null;
  // 周次段：[1-3节] 之前的部分，去空格后按 ，,、;； 拆开
  const sectionMatch = text.match(/\[([^\]]*)\]/);
  const beforeSection = sectionMatch ? text.slice(0, text.indexOf(sectionMatch[0])) : text;
  const weekPart = beforeSection.replace(/^.*?时间[:：]/, '').replace(/[()（）]/g, '');
  if (/单/.test(weekPart)) oddOnly = true;
  if (/双/.test(weekPart)) evenOnly = true;
  const cleaned = weekPart.replace(/[单双周\s]/g, '');
  const segRe = /(\d{1,2})(?:\s*[-~～至]\s*(\d{1,2}))?/g;
  let seg;
  while ((seg = segRe.exec(cleaned)) !== null) {
    const first = Number(seg[1]);
    const last = seg[2] === undefined ? first : Number(seg[2]);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > 52) {
      throw new HttpError(422, '课表周次超出第 1 至 52 周范围，请确认当前学期课表');
    }
    for (let week = first; week <= last; week++) weeks.push(week);
  }
  if (oddOnly && evenOnly) throw new HttpError(422, '课表周次同时标注单双周，无法确定具体周次');
  const filtered = weeks.filter((week) => (oddOnly ? week % 2 === 1 : evenOnly ? week % 2 === 0 : true));
  if (!filtered.length) throw new HttpError(422, '课表周次为空，无法确定上课周次');
  if (sectionMatch) {
    const range = sectionMatch[1].replace(/[^\d-~～至]/g, '');
    const parts = range.split(/[-~～至]/);
    const start = Number(parts[0]);
    const end = parts[1] === undefined ? start : Number(parts[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new HttpError(422, '课表节次格式无效，无法确定上课节次');
    }
    sections = { start, end };
  }
  return { weeks: [...new Set(filtered)].sort((a, b) => a - b), sections };
}

function field(text, label) {
  const match = text.match(new RegExp(label + '[:：]\\s*([^;；\\n]*)'));
  return match ? match[1].trim() : '';
}

function pushCourse(list, course) {
  const key = [course.courseName, course.teacher, course.location, course.dayIndex, course.startSection, course.endSection, course.weeks.join(',')].join('\u0001');
  if (list.some((item) => item.key === key)) return;
  list.push({ key, ...course });
}

/** 强智 qz-weeklyTable：表头含星期列，单元格 qz-hasCourse-title + 「老师:…;时间:…;地点:…」。 */
function parseQzTable(html) {
  const headEnd = html.search(/<\/thead>/i);
  const headHtml = headEnd >= 0 ? html.slice(0, headEnd) : '';
  const dayColumns = [];
  for (const th of headHtml.match(/<th\b[^>]*>[\s\S]*?<\/th>/gi) || []) {
    const text = cellText(th).replace(/\s+/g, '');
    const day = WEEKDAYS[text];
    if (day !== undefined) dayColumns.push({ col: dayColumns.length + 1, day });
  }
  if (dayColumns.length < 5) throw new HttpError(422, '当前页面不是可识别的学期二维课表，请切换到二维表视图');
  const bodyStart = headEnd >= 0 ? headEnd : 0;
  const table = html.slice(bodyStart);
  const volumesByCol = new Map();
  let rowIndex = 0;
  const grid = expandGrid(eachRow(table));
  for (const row of grid) {
    rowIndex += 1;
    if (!Array.isArray(row)) continue;
    for (const column of dayColumns) {
      const cellHtml = row[column.col];
      if (!cellHtml) continue;
      if (!/qz-hasCourse/.test(cellHtml)) continue;
      const titleMatches = [...cellHtml.matchAll(/qz-hasCourse-title[^>]*>([\s\S]*?)<\//gi)];
      const detailMatches = [...cellHtml.matchAll(/qz-hasCourse-detailitem[^>]*>([\s\S]*?)<\/span>/gi)];
      const count = Math.max(titleMatches.length, detailMatches.length);
      if (!count) throw new HttpError(422, `第 ${rowIndex} 个节次行、星期${'一二三四五六日'[column.day]} 的课程块缺少课程信息`);
      for (let index = 0; index < count; index++) {
        const name = titleMatches[index] ? cellText(titleMatches[index][1]) : '';
        const detail = detailMatches[index] ? cellText(detailMatches[index][1]) : '';
        if (!name) throw new HttpError(422, `第 ${rowIndex} 个节次行存在无课程名的课程块，无法确定课程`);
        const schedule = parseSchedule(detail);
        if (!schedule.sections) throw new HttpError(422, `「${name}」缺少明确节次，无法确定上课节次`);
        if (!volumesByCol.has(column.day)) volumesByCol.set(column.day, []);
        pushCourse(volumesByCol.get(column.day), {
          courseName: name, teacher: field(detail, '老师'), location: field(detail, '地点'),
          dayIndex: column.day, startSection: schedule.sections.start, endSection: schedule.sections.end,
          weeks: schedule.weeks
        });
      }
    }
  }
  const courses = [];
  for (const list of volumesByCol.values()) for (const course of list) courses.push(toProtocolCourse(course));
  if (!courses.length) throw new HttpError(422, '当前学期课表没有课程，请确认已选择本学期后重试');
  return courses;
}

/**
 * 青果 #mytable：7 个课程单元格按星期排列，每格内 <div class="kbcontent"> 为一个课程块，
 * 块内以 <br> 分隔「课程名 / 老师 / 时间(含[节次]) / 地点」，节次取自文本而非行号。
 */
function parseKingosoftTable(html) {
  const grid = expandGrid(eachRow(html));
  const courses = [];
  for (const row of grid) {
    if (!Array.isArray(row)) continue;
    for (let column = 0; column < row.length; column++) {
      const cellHtml = row[column] || '';
      if (!/kbcontent/i.test(cellHtml)) continue;
      const blocks = [...cellHtml.matchAll(/<div[^>]*class="[^"]*kbcontent[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)];
      for (const block of blocks) {
        const lines = cellText(block[1]).split('\n').map((line) => line.trim()).filter(Boolean);
        if (lines.length < 3) throw new HttpError(422, '青果课表课程块格式不完整，无法确定课程信息');
        if (!lines[0]) throw new HttpError(422, '青果课表存在无课程名的课程块，无法确定课程');
        const schedule = parseSchedule(lines[2]);
        if (!schedule.sections) throw new HttpError(422, `「${lines[0]}」缺少明确节次，无法确定上课节次`);
        pushCourse(courses, {
          courseName: lines[0], teacher: lines[1], location: lines[3] || '',
          dayIndex: column, startSection: schedule.sections.start, endSection: schedule.sections.end,
          weeks: schedule.weeks
        });
      }
    }
  }
  if (!courses.length) throw new HttpError(422, '当前学期课表没有课程，请确认已选择本学期后重试');
  return courses.map(toProtocolCourse);
}

/** 依据采集到的内容自动判断教务系统类型并解析。 */
function parseDeterministic(html) {
  if (typeof html !== 'string' || !html.trim()) throw new HttpError(400, '课表页面内容为空');
  if (/qz-weeklyTable/i.test(html)) return { system: 'qz', courses: parseQzTable(html) };
  if (/id\s*=\s*["']?mytable/i.test(html) || /kbcontent/i.test(html)) return { system: 'kingosoft', courses: parseKingosoftTable(html) };
  throw new HttpError(422, '未识别到强智或青果的学期二维课表，请切换到「二维表」视图后重试');
}

module.exports = {
  parseDeterministic, parseQzTable, parseKingosoftTable, parseSchedule, cellText, expandGrid,
  toProtocolCourse, toWeekRanges
};
