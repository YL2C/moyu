import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectPlayStatus as project } from '../js/views/play-status.js';
import { cat, chunks } from './play-status-fixture.js';

test('季淮北手账本按实际模板顺序展示六个字段和三条存档', () => {
  const view = project('正文内容。\n' + cat);
  assert.equal(view.mainText, '正文内容。\n');
  assert.deepEqual(view.blocks[0].rows, [
    { label: 'Intro', values: ['(｡•́︿•̀｡)', '晚上十一点，季家卧室'] },
    { label: 'Appearance', values: ['黑色家居服', '靠在床头'] },
    { label: 'Bars', values: ['72', '41'] },
    { label: 'Thoughts', values: ['她今天是不是不开心', '还是不要问太紧'] },
    { label: 'Money', values: ['3200', '860', '120000', '今天买了两本书'] },
    { label: 'Saves', records: [['第一次一起吃夜宵'], ['她第一次主动留下来'], ['今天吵架后和好']] },
  ]);
});

test('连续存档可换行，保留值内 # 和模型未填的占位词', () => {
  const { blocks } = project(`< Cat >
[Intro]{{颜文字}}{{环境}}
[事件1]#{{第一次见面｜咖啡厅｜他替我拿走了冰美式}}
#{{周五晚上｜季家｜#留宿}}
#{{生日｜海边｜他说以后每年都陪我}}
[位置]{{房间#2}}{{跨行
文字}}
</CAT >`);
  assert.deepEqual(blocks[0].rows, [
    { label:'Intro', values:['颜文字','环境'] },
    { label:'事件1', records:[['第一次见面','咖啡厅','他替我拿走了冰美式'],['周五晚上','季家','#留宿'],['生日','海边','他说以后每年都陪我']] },
    { label:'位置', values:['房间#2','跨行\n文字'] },
  ]);
});

test('竖线记录、键值与普通文字混排，多卡片按出现顺序分离', () => {
  const view = project(`第一段。
<cat>
[Intro|笑脸|室内]
[Bars|在意|真心]
[Money|收入|支出|资产|吐槽]
[Saves|#01|时间|地点|标题|房间#3#02|周五|海边|月光|安静]
[Book|书名|摘要|感想]
</cat>
第二段。
<status>
【好感度】80
地点：码头
Time: 20:30
- 天气：晴
没有字段的文字。
</status><diary>今天很好。</diary>`);
  assert.equal(view.mainText, '第一段。\n\n第二段。\n');
  assert.deepEqual(view.blocks.map(b => b.name), ['cat','status','diary']);
  assert.deepEqual(view.blocks[0].rows, [
    { label:'Intro', values:['笑脸','室内'] },
    { label:'Bars', values:['在意','真心'] },
    { label:'Money', values:['收入','支出','资产','吐槽'] },
    { label:'Saves', numbered:true, records:[['01','时间','地点','标题','房间#3'],['02','周五','海边','月光','安静']] },
    { label:'Book', values:['书名','摘要','感想'] },
  ]);
  assert.deepEqual(view.blocks[1].rows, [
    { label:'好感度', values:['80'] }, { label:'地点', values:['码头'] },
    { label:'Time', values:['20:30'] }, { label:'天气', values:['晴'] }, { text:'没有字段的文字。' },
  ]);
});

test('自定义标签须有结构，HTML、思考、代码示例和普通文本不参与解析', () => {
  for (const tag of 'cat status panel diary notebook stat stats hud journal memo tracker state card info'.split(' ')) {
    assert.equal(project('<'+tag+'>文字</'+tag+'>').blocks.length, 1);
  }
  for (const tag of 'think thinking analysis reasoning details summary div span p br a img pre code table blockquote ul ol li h1 h6 script style section html b i kbd textarea'.split(' ')) {
    const raw = '<'+tag+'>地点：室内</'+tag+'>';
    assert.equal(project(raw).mainText, raw);
  }
  const code = ['示例', '```text',cat,'```','~~~',cat,'~~~','`<cat>[X|1]</cat>`',
    '``<cat>[X|2]</cat>``','<pre>'+cat+'</pre>', '<think>'+cat+'</think>', '<!--'+cat+'-->',
    '<xxx>普通文字</xxx>', '<abc>https://a.example</abc>', '<x-y>地点：这里</x-y>'].join('\n');
  const view = project(code+'<xxx>地点：海边</xxx>');
  assert.equal(view.mainText, code);
  assert.deepEqual(view.blocks, [{name:'xxx',rows:[{label:'地点',values:['海边']}]}]);
});

test('流式拆分标签、双花括号和闭合标签均不泄漏半行，停止后恢复残缺原文', () => {
  let source = '正文。';
  for (const chunk of chunks.slice(0,-1)) {
    source += chunk;
    const view = project(source,true);
    assert.equal(view.mainText, '正文。');
    assert.equal(view.blocks.length,0);
    if (source.includes('>')) assert.ok(view.pending);
  }
  const complete = project(source+chunks.at(-1),true);
  assert.equal(complete.blocks.length,1);
  assert.deepEqual(complete.blocks[0].rows[0].values,['(｡•́︿•̀｡)','晚上']);
  for (let i=1; i<cat.length; i++) assert.equal(project('正文'+cat.slice(0,i),true).mainText,'正文');
  const raw = '<cat>\n[Intro]{{测试}}';
  const stopped = project('正文'+raw);
  assert.equal(stopped.mainText+stopped.rawTail,'正文'+raw);
  assert.ok(!stopped.pending);
  const broken = ['[Intro]{{只有左括号','[Intro]{内容}','[Intro]{{内容','[Intro]普通内容'];
  assert.deepEqual(project('<cat>'+broken.join('\n')+'\n[末行]{{正常}}</cat>').blocks[0].rows,
    [...broken.map(text => ({text})),{label:'末行',values:['正常']}]);
});

test('无关的开标签和单行残缺模板不吞掉后续卡片或键值行', () => {
  const raw = '<other>未结束\n<cat>\n[Intro]{{中断\n地点：钟楼\n  原始行  \n</cat>';
  const view = project(raw);
  assert.equal(view.mainText, '<other>未结束\n');
  assert.deepEqual(view.blocks[0].rows, [
    {text:'[Intro]{{中断'}, {label:'地点',values:['钟楼']}, {text:'  原始行  '},
  ]);
});

test('手账混合语法保留列内明细、记录中的井号和跨行摘录', async () => {
  const { journal } = await import('./play-status-fixture.js');
  const { rows } = project(journal.replace('幸好带了伞。', '房间#2|门口')).blocks[0];
  assert.deepEqual(rows.map(row => row.label), ['Intro', 'Appearance', 'Bars', 'Thoughts', 'Money', 'Saves', 'Book']);
  assert.deepEqual(rows[2].values, ['72', '41.25']);
  assert.deepEqual(rows[4].values, ['工资;+3200|稿费;+500', '矿泉水2瓶;-6 冰棍2根;-6', '15420', '冰棍买了两根，一根留给她。']);
  assert.equal(rows[5].records.length, 3);
  assert.deepEqual(rows[5].records[2], ['03', '周五晚上', '街角', '一起躲雨', '房间#2', '门口']);
  const raw = '<cat>\n[Bars|72|41][Money|0|0|80|备注]\n[Book|书名|{{第一行\n第二行}}|短评]\n[Bad|{{坏值]\n</cat>';
  assert.deepEqual(project(raw).blocks[0].rows, [
    { label: 'Bars', values: ['72','41'] }, { label: 'Money', values: ['0','0','80','备注'] },
    { label: 'Book', values: ['书名','第一行\n第二行','短评'] }, { text: '[Bad|{{坏值]' },
  ]);
});

test('颜文字的孤立反引号不隐藏手账结束标签，漏写结束标签时也能分出后续的弹幕与选项', async () => {
  const { parseReply } = await import('../js/parse.js');
  const face = '(´﹏`; )';
  const open = '<cat>\n[Intro|'+face+'|5月13日 / 17:16 / 晴热 / 花园]\n[Appearance|白衬衫|坐着]\n[Bars|51|12]\n';
  const comments = '\n【弹幕】\n溪水｜来啦！\n星光｜出发吧。';
  const actions = '\n【选项】\nA. 回家\nB. 吃饭\nC. 阅读\nD. 休息';
  for (const end of ['</cat>', '']) {
    for (const extras of [comments, actions, comments + actions]) {
      const source = '正文。\n' + open + end + extras;
      for (const live of [true, false]) {
        const view = project(source,live);
        assert.equal(view.blocks.length,1);
        assert.equal(view.rawTail,undefined);
        assert.equal(view.blocks[0].rows[0].values[0],face);
        assert.equal(view.blocks[0].rows.length,3);
        const parsed = parseReply(view.mainText);
        assert.equal(parsed.body,'正文。');
        assert.deepEqual(parsed.danmu.map(d=>d.name),extras===actions ? [] : ['溪水','星光']);
        assert.deepEqual(parsed.options,extras===comments ? [] : ['回家','吃饭','阅读','休息']);
      }
    }
  }
  assert.ok(project(open,true).pending);
  assert.equal(project(open,false).rawTail,open);
  assert.equal(project(open+'【弹幕】\n未写完').rawTail,open+'【弹幕】\n未写完');
  const code = '看这个例子：``\n<cat>\n[Bars|2|3]\n</cat>\n``';
  assert.equal(project(code).mainText,code);
  assert.equal(project('孤立` 后接 ``<cat>[X|例子]</cat>``').blocks.length,0);
});

test('线上消息只在正文原位置转成文字，不把时间、动态、校验段误作手账', () => {
  const raw = ['<cot>检查：草稿\n<cat>[Bars|1|2]</cat></cot>', '# 街角', '他点亮了手机。',
    '<bgm>月光 - 风</bgm>', '<XT>20:17</XT>', '<L_TXT>小雨|a.png|你到哪了？</L_TXT>',
    '<R_TXT>{{我}}|{{b.png}}|{{在楼下}}</R_TXT>', '<L_VC>小雨|a.png|5s|马上就来。</L_VC>',
    '<R_IMG>我|b.png|一张街景</R_IMG>', '<L_EMJ>小雨|a.png|https://example.test/p.gif</L_EMJ>',
    '<L_ORE>小雨|a.png|书店|100米</L_ORE>', '<R_ZZ>我|b.png|车费|12</R_ZZ>',
    '<L_HB>小雨|a.png|谢谢</L_HB>', '<Tap>小雨拍了拍你</Tap>', '<T>晚安|20:35|8|3|2|4|1</T>',
    '他放下手机。',cat,'【弹幕】','风铃｜看到了','【选项】','A. 等待','B. 离开'].join('\n');
  const { mainText, blocks } = project(raw);
  assert.equal(blocks.length,1);
  assert.doesNotMatch(mainText,/草稿|<\/?\w+>|\.png|https:|\{\{|\|/);
  assert.match(mainText,/点亮了手机.*月光 - 风.*20:17.*小雨〕你到哪了？.*我〕在楼下.*语音 5s.*马上就来。.*一张街景.*表情包.*书店.*100米.*转账 12.*车费.*红包.*谢谢.*拍了拍你.*晚安.*查看 8.*放下手机/s);
  assert.equal(project('正文\n<cot>检查：草稿',true).mainText, '正文\n');
  assert.equal(project('正文\n<L_TXT>小雨|a.png|未完',true).mainText,'正文\n');
  for (const sample of ['<L_TXT>格式不全</L_TXT>', '`<XT>20:17</XT>`', '<pre><L_TXT>我|a.png|晚安</L_TXT></pre>',
    '```text\n<cot>这是示例</cot>\n<R_TXT>我|a.png|示例</R_TXT>\n```']) {
    assert.equal(project(sample).mainText, sample);
  }
});

test('通用手账按名称解析指标，兼容混合花括号、全角竖线、分行与存档', async () => {
  const { dynamicJournal } = await import('./play-status-fixture.js');
  for (const raw of [dynamicJournal, dynamicJournal.replaceAll('|','｜').replaceAll('\n#','#')]) {
    const { rows } = project(raw).blocks[0];
    assert.deepEqual(rows.map(r => r.label), ['Intro','Appearance','Bars','Thoughts','Saves','Book']);
    assert.deepEqual(rows[2].records.map(r => r.slice(0,2)), [['好感度','35'],['逗弄欲','70'],['期待感','60']]);
    assert.match(rows[2].records[1][2], /我偏要问她.*他想逗她开口。\)$/);
    assert.equal(rows[4].records.length, 3);
  }
  const raw = '<cat>[Bars|#{{好感度}}|{{0}}|{{记号#1|值}}#警惕|100|别靠近。]</cat>';
  assert.deepEqual(project(raw).blocks[0].rows[0].records,[['好感度','0','记号#1|值'],['警惕','100','别靠近。']]);
  assert.equal(project(raw.slice(0,-6),true).pending,true);
});
