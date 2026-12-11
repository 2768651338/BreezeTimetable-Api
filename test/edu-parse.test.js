'use strict';

// 教务确定性解析与 AI 解析管道的协议测试。
// 夹具是从真实采集页派生的匿名化结构样本：保留 rowspan、多课程单元格、单双周等真实形态，
// 只替换课程名/教师/地点为中性占位，避免个人信息进入版本控制。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { parseSchedule, parseQzTable, parseKingosoftTable, parseDeterministic, cellText } = require('../src/edu-parse');

test('startup rejects unknown disabled education adapters', async () => {
  await assert.rejects(createApp({ env: { EDU_DISABLED_SCHOOLS: 'gxstnu,unknown' } }),
    /EDU_DISABLED_SCHOOLS 包含未知教务适配编号/);
});

const QZ_TABLE = `<table class="qz-weeklyTable"><thead class="qz-weeklyTable-thead"><tr class="qz-weeklyTable-tr">
<th class="qz-weeklyTable-th qz-weeklyTable-label">周次</th>
<th class="qz-weeklyTable-th">星期一</th><th class="qz-weeklyTable-th">星期二</th>
<th class="qz-weeklyTable-th">星期三</th><th class="qz-weeklyTable-th">星期四</th>
<th class="qz-weeklyTable-th">星期五</th><th class="qz-weeklyTable-th">星期六</th>
<th class="qz-weeklyTable-th">星期日</th></tr></thead>
<tbody class="qz-weeklyTable-thbody">
<tr class="qz-weeklyTable-tr">
  <td class="qz-weeklyTable-td qz-weeklyTable-label"><div class="td-cell"><div class="index-title">第一大节(1-2)</div>
    <div class="index-detailtext">(01、02小节)</div><div class="index-detailtext"><span> 08:20~09:45</span></div></div></td>
  <td rowspan="2" class="qz-weeklyTable-td qz-hasCourse qz-mixrow"><div class="td-cell">
    <ul class="courselists hasMoreCourse">
      <li class="courselists-item qz-hasCourse-1">
        <div class="qz-hasCourse-title qz-ellipse">课程甲</div>
        <p class="qz-hasCourse-detaillists"><span class="qz-hasCourse-detailitem qz-hasCourse-abbrinfo">
          老师:教师甲;时间:1-10周[1-3节];地点:教学楼A101</span></p>
      </li>
      <li class="courselists-item qz-hasCourse-1">
        <div class="qz-hasCourse-title qz-ellipse">课程乙</div>
        <p class="qz-hasCourse-detaillists"><span class="qz-hasCourse-detailitem qz-hasCourse-abbrinfo">
          老师:教师乙;时间:1-16周(单)[1-2节];地点:教学楼B202</span></p>
      </li>
    </ul></div></td>
  <td class="qz-weeklyTable-td qz-hasCourse"><div class="td-cell">
    <ul class="courselists"><li class="courselists-item qz-hasCourse-2">
      <div class="qz-hasCourse-title qz-ellipse">课程丙</div>
      <p class="qz-hasCourse-detaillists"><span class="qz-hasCourse-detailitem qz-hasCourse-abbrinfo">
        老师:教师丙;时间:12-16周[1-3节];地点:教学楼C303</span></p>
    </li></ul></div></td>
  <td class="qz-weeklyTable-td qz-default"></td><td class="qz-weeklyTable-td qz-default"></td>
  <td class="qz-weeklyTable-td qz-default"></td><td class="qz-weeklyTable-td qz-default"></td>
  <td class="qz-weeklyTable-td qz-default"></td>
</tr>
<tr class="qz-weeklyTable-tr">
  <td class="qz-weeklyTable-td qz-weeklyTable-label"><div class="td-cell"><div class="index-title">第二大节(3-4)</div>
    <div class="index-detailtext"><span> 10:00~11:35</span></div></div></td>
  <td class="qz-weeklyTable-td qz-default"></td>
  <td class="qz-weeklyTable-td qz-hasCourse"><div class="td-cell">
    <ul class="courselists"><li class="courselists-item qz-hasCourse-3">
      <div class="qz-hasCourse-title qz-ellipse">课程丁</div>
      <p class="qz-hasCourse-detaillists"><span class="qz-hasCourse-detailitem qz-hasCourse-abbrinfo">
        老师:教师丁;时间:3-15周(双)[3-4节];地点:教学楼D404</span></p>
    </li></ul></div></td>
  <td class="qz-weeklyTable-td qz-default"></td><td class="qz-weeklyTable-td qz-default"></td>
  <td class="qz-weeklyTable-td qz-default"></td><td class="qz-weeklyTable-td qz-default"></td>
  <td class="qz-weeklyTable-td qz-default"></td>
</tr>
</tbody></table>`;

test('parseSchedule 展开连续周、单双周与节次', () => {
  assert.deepEqual(parseSchedule('老师:甲;时间:1-3周[1-2节];地点:A').weeks, [1, 2, 3]);
  assert.deepEqual(parseSchedule('老师:甲;时间:1-3周[1-2节];地点:A').sections, { start: 1, end: 2 });
  assert.deepEqual(parseSchedule('时间:15周[3节]').weeks, [15]);
  assert.deepEqual(parseSchedule('时间:15周[3节]').sections, { start: 3, end: 3 });
  // 单双周必须展开为显式周次，不能保留标记或退化成全部周次
  const odd = parseSchedule('时间:1-9周(单)[1-2节]').weeks;
  assert.deepEqual(odd, [1, 3, 5, 7, 9]);
  const even = parseSchedule('时间:2-10周(双)[1-2节]').weeks;
  assert.deepEqual(even, [2, 4, 6, 8, 10]);
  // 多段周次
  assert.deepEqual(parseSchedule('时间:1-2,5,9-10周[1-2节]').weeks, [1, 2, 5, 9, 10]);
});

test('parseSchedule 拒绝无法确定的周次与节次', () => {
  assert.throws(() => parseSchedule('时间:[1-2节]'), /周次为空|无法确定/);
  assert.throws(() => parseSchedule('时间:1-60周[1-2节]'), /超出/);
  assert.throws(() => parseSchedule('时间:5-3周[1-2节]'), /超出|无法确定/);
  assert.throws(() => parseSchedule('时间:1-2周[3-1节]'), /节次格式无效/);
  // 单双周同时标注时不得猜测
  assert.throws(() => parseSchedule('时间:1-9周(单)(双)[1-2节]'), /同时标注单双周/);
});

test('parseQzTable 正确跨 rowspan 映射星期与节次', () => {
  const courses = parseQzTable(QZ_TABLE);
  assert.equal(courses.length, 4);
  const byName = Object.fromEntries(courses.map((c) => [c.courseName, c]));
  // 输出必须是既有课程协议：sections:{start,end} 与 weeks:[{start,end}]，不得是扁平字段
  assert.equal(byName['课程甲'].sections.start, 1);
  assert.equal(byName['课程甲'].sections.end, 3);
  assert.deepEqual(byName['课程甲'].weeks, [{ start: 1, end: 10 }]);
  assert.equal(Object.hasOwn(byName['课程甲'], 'startSection'), false);
  // 课程甲在 rowspan=2 单元格里，星期一，节次来自文本而非行号
  assert.equal(byName['课程甲'].dayIndex, 0);
  // 同一单元格的第二门课必须解析出来，不能被第一条覆盖；单双周展开后必须压缩成连续段
  assert.equal(byName['课程乙'].dayIndex, 0);
  assert.deepEqual(byName['课程乙'].weeks, [
    { start: 1, end: 1 }, { start: 3, end: 3 }, { start: 5, end: 5 },
    { start: 7, end: 7 }, { start: 9, end: 9 }, { start: 11, end: 11 },
    { start: 13, end: 13 }, { start: 15, end: 15 }
  ]);
  assert.equal(byName['课程丙'].dayIndex, 1);
  // rowspan 单元格在第二行被继承，不能被当成新的星期二课程
  assert.equal(byName['课程丁'].dayIndex, 2);
  assert.deepEqual(byName['课程丁'].weeks, [
    { start: 4, end: 4 }, { start: 6, end: 6 }, { start: 8, end: 8 },
    { start: 10, end: 10 }, { start: 12, end: 12 }, { start: 14, end: 14 }
  ]);
  assert.deepEqual(byName['课程丁'].sections, { start: 3, end: 4 });
  for (const course of courses) {
    assert.ok(course.courseName);
    assert.ok(course.teacher);
    assert.ok(course.location);
    assert.ok(course.weeks.length > 0);
    assert.ok(course.sections.start >= 1 && course.sections.end >= course.sections.start);
    assert.ok(course.dayIndex >= 0 && course.dayIndex <= 6);
  }
});

test('parseQzTable 拒绝非学期二维课表与缺少节次的课程块', () => {
  assert.throws(() => parseQzTable('<table><tr><td>无表头</td></tr></table>'), /不是可识别的学期二维课表/);
  const noSection = QZ_TABLE.replace('时间:1-10周[1-3节]', '时间:1-10周');
  assert.throws(() => parseQzTable(noSection), /缺少明确节次/);
  const noName = QZ_TABLE.replace('>课程甲<', '><');
  assert.throws(() => parseQzTable(noName), /无课程名|课程名/);
});

test('parseKingosoftTable 解析青果 kbcontent 块', () => {
  // 真实青果块顺序：课程名 / 老师 / 时间(含[节次]) / 地点
  const kingosoft = `<table id="mytable"><tr>
    <td class="td"><div class="kbcontent">课程戊<br>教师戊<br>1-16周[1-2节]<br>教学楼E505</div></td>
    <td class="td"><div class="kbcontent">课程己<br>教师己<br>2-8周(双)[3-4节]<br>教学楼F606</div></td>
    <td class="td"></td><td class="td"></td><td class="td"></td><td class="td"></td><td class="td"></td>
  </tr></table>`;
  const courses = parseKingosoftTable(kingosoft);
  assert.equal(courses.length, 2);
  const byName = Object.fromEntries(courses.map((c) => [c.courseName, c]));
  assert.equal(byName['课程戊'].teacher, '教师戊');
  assert.equal(byName['课程戊'].location, '教学楼E505');
  assert.equal(byName['课程戊'].dayIndex, 0);
  assert.deepEqual(byName['课程戊'].sections, { start: 1, end: 2 });
  assert.deepEqual(byName['课程戊'].weeks, [{ start: 1, end: 16 }]);
  assert.equal(byName['课程己'].dayIndex, 1);
  assert.deepEqual(byName['课程己'].weeks, [
    { start: 2, end: 2 }, { start: 4, end: 4 }, { start: 6, end: 6 }, { start: 8, end: 8 }
  ]);
  assert.deepEqual(byName['课程己'].sections, { start: 3, end: 4 });
  // 缺少节次的青果块必须整批拒绝，不能按行号猜测
  const noSection = '<table id="mytable"><tr><td class="td"><div class="kbcontent">课程<br>教师<br>1-16周<br>地点</div></td></tr></table>';
  assert.throws(() => parseKingosoftTable(noSection), /缺少明确节次/);
});

test('parseDeterministic 自动识别系统类型并整批失败', () => {
  assert.equal(parseDeterministic(QZ_TABLE).system, 'qz');
  const kingosoft = '<table id="mytable"><tr><td><div class="kbcontent">课程<br>教师<br>1-2周[1-2节]<br>地点</div></td></tr></table>';
  assert.equal(parseDeterministic(kingosoft).system, 'kingosoft');
  assert.throws(() => parseDeterministic('<html><body>登录页</body></html>'), /未识别到/);
  assert.throws(() => parseDeterministic(''), /内容为空/);
  // 空课表不能伪装成解析成功
  const emptyQz = QZ_TABLE.replace(/qz-hasCourse/g, 'qz-default');
  assert.throws(() => parseDeterministic(emptyQz), /没有课程|不是可识别/);
});

test('cellText 处理换行、标签与实体', () => {
  assert.equal(cellText('甲<br>乙'), '甲\n乙');
  assert.equal(cellText('<span>甲</span>&nbsp;<span>乙</span>'), '甲 乙');
  assert.equal(cellText('甲&amp;乙'), '甲&乙');
});
