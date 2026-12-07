const buried = [
  [3, '渡鸦旧信', '她在白塔台阶拾到渡鸦旧信，信末画着缺了一角的月亮。'],
  [8, '玻璃船票', '玻璃船票夹在第六卷的扉页，落款是北岸车站。'],
  [12, '白瓷袖扣', '白瓷袖扣来自旧城裁缝铺，背面刻了两道竖线。'],
  [17, '星形钥匙', '林舟把星形钥匙送给许秋，她将它贴身收藏了十年。'],
  [21, '三角邮戳', '三角邮戳是档案馆特制的，墨颜色比海水更深。'],
  [24, '琥珀杯垫', '琥珀杯垫原本在渡船餐厅，整修时被林舟买走。'],
  [28, '月银指环', '许秋的月银指环是她母亲的遗物，内侧刻着旧姓。'],
  [31, '石榴地图', '石榴地图背面标明了钟楼的两道封闭楼梯。'],
  [35, '细蓝丝线', '细蓝丝线用来缝许秋的旅行手账，是她在南港买的。'],
  [42, '玻璃温室', '玻璃温室里，许秋先握住林舟的手，林舟低头吻了她，两人终于把心意说破。'],
  [47, '青铜门环', '青铜门环上有木匠刻的一串数字，来自旧桥对岸。'],
  [50, '雾色门牌', '雾色门牌从北街换下来，保存在林舟家的壁橱。'],
  [55, '菱形票根', '菱形票根是那场停电音乐会唯一留下的凭证。'],
  [59, '远岛徽章', '远岛徽章由许秋亲手别在林舟的行李上。'],
  [63, '乌木钢笔', '乌木钢笔墨囊已坏，许秋仍用它描画新书的封面。'],
  [68, '钟楼雨夜', '那个钟楼雨夜，林舟将伞推给许秋，许秋答应以后再也不瞒着他远行。'],
  [74, '紫藤信笺', '紫藤信笺压在铜镇纸之下，是剧场重开那天写的。'],
  [83, '鲸纹手帕', '鲸纹手帕当晚藏在树根下，后来被几个学徒还了回来。'],
  [91, '晨星印记', '晨星印记直到桥塌的当天才被发现，图案是倒过来的。'],
  [98, '旧戏院铜铃', '旧戏院铜铃被林舟收好，等许秋回来再挂回廊檐。'],
];

export const recallQuestions = buried.map(([chapter, target]) => ({
  chapter, target, request: ({
    17: '写她以前收到后一直留着的东西。',
    42: '想看他们关系第一次明显越界那一次。',
    68: '写他们以前那个雨夜。',
  })[chapter] || '照应以前的「' + target + '」。',
}));

export function longExtraStory() {
  const story = { id: 'extra-long', headId: 'a114', protagonist: { name: '林舟' },
    world: '当前世界设定写着仅存在于设定字段的标记。', cards: [
      { name: '许秋', aliases: '秋秋', now: '当前角色状态标记' },
    ] };
  const nodes = new Map();
  let parentId = null;
  for (let n = 1; n <= 114; n++) {
    const data = buried.find(([chapter]) => chapter === n);
    let text = data?.[2] ?? `巡街抄写员把账页挪到木桌上。第 ${n} 册例行清点后收回库房。`;
    if (n === 14) text = '林舟在白天将一束鲜花送给路人，路人当场转交了弟弟。';
    if (n === 38) text = '雨夜，林舟替陈荷关了院门，这次许秋没有在场。';
    if (n === 69) text = '第二个雨夜，许秋独自把淋湿的报纸塞进门缝，林舟在外地。';
    if (n === 71) text += ' 未来隔离专用标记。';
    if (n === 106) text += ' 近况隔离专用标记。';
    const id = 'a' + n;
    const user = { id: 'u' + n, parentId, storyId: story.id, role: 'user', kind: 'play', text: '翻开账册。' };
    nodes.set(user.id, user);
    nodes.set(id, { id, parentId: user.id, storyId: story.id, role: 'assistant', kind: 'play', status: 'done', text: `# 章节 ${n}\n\n${text}` });
    parentId = id;
  }
  nodes.set('old-branch', { id: 'old-branch', parentId: 'a16', storyId: story.id, role: 'assistant', kind: 'play', status: 'done',
    text: '# 旧分支\n\n星形钥匙正是旧分支独有的更相关证据。' });
  return { story, nodes };
}
