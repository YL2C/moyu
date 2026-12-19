"""Real play/IndexedDB, synthetic model endpoints. Serve the repo at 127.0.0.1:8976."""
from shutil import which
from playwright.sync_api import expect, sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=which('chromium'))
    page = browser.new_page(viewport={'width': 390, 'height': 844}, service_workers='block')
    page.set_default_timeout(18000)
    page.goto('http://127.0.0.1:8976/index.html')
    page.evaluate(r"""async () => {
      const { db } = await import('/js/db.js');
      const story = {id:'s',title:'河畔',headId:'a40',world:'沿河小镇。',rules:'保持连续。',modules:{},
        cards:[],memEvery:0,options:false,danmu:false,connectionId:'main',recallConnectionId:'helper',recallEnabled:true};
      await db.put('stories',story);
      const nodes = [];
      const facts = ['白鹭渡口的约定是冬至日落时在旧钟楼相见。','蓝色信封藏在榆树下，只有玩家知道，阿青不知情。'];
      for (let i=1; i<=40; i++) {
        nodes.push({id:'u'+i,storyId:'s',parentId:i>1?'a'+(i-1):null,role:'user',kind:i===1?'start':'play',text:'沿河走第'+i+'步',createdAt:i*2});
        nodes.push({id:'a'+i,storyId:'s',parentId:'u'+i,role:'assistant',kind:'play',status:'done',createdAt:i*2+1,
          text:facts[i-1] || '石桥上经过第'+i+'辆马车。', ...(i===35?{checkpoint:{upTo:35,early:'你已经来到河边。'}}:{})});
      }
      await db.putMany('nodes',nodes);
      for (const model of ['main','helper']) await db.put('connections',{id:model,format:'openai',model,
        apiKey:'fixture',baseUrl:'https://recall.test/v1',stream:false});
      await db.kvSet('relay',{on:false});
      const fetchOriginal = window.fetch;
      window.main = [];
      window.helpers = [];
      window.mode = 'hit';
      window.fetch = async (url,init) => {
        if (!String(url).startsWith('https://recall.test/')) return fetchOriginal(url,init);
        const body = JSON.parse(init.body);
        const answer = content => Response.json({ choices:[{message:{content},finish_reason:'stop'}],
          usage:{prompt_tokens:500,completion_tokens:20} });
        if (body.model === 'helper') {
          const {choices,input} = JSON.parse(body.messages.at(-1).content);
          helpers.push(choices);
          if (mode==='fail') return new Response('fixture error',{status:503});
          if (mode==='miss') return answer('[]');
          if (mode==='timeout') return new Promise(resolve => {
            window.helperSignal=init.signal;
            window.late=()=>resolve(answer(JSON.stringify([{id:1,quote:facts[0]}])));
          });
          const hit = choices.find(c => c.text === facts[input.includes('蓝色信封')?1:0]);
          return answer(JSON.stringify(hit?[{id:hit.id,quote:hit.text}]:[]));
        }
        main.push(init.body);
        const text = body.messages.at(-1).content;
        const reply = text.includes(facts[0]) ? '他指向旧钟楼，提醒你别错过冬至日落。'
          : text.includes(facts[1]) && text.includes('保持角色信息差') ? '阿青摇头说自己并不知情。' : '河面上起了风。';
        return answer('[MOYU_FINAL]\n'+reply+'\n[/MOYU_FINAL]');
      };
      location.hash='#/play/s';
    }""")

    def send(text, number, status):
        page.get_by_placeholder('自由输入…').fill(text)
        page.get_by_role('button', name='发送', exact=True).first.click()
        page.wait_for_function('n => main.length===n', arg=number)
        expect(page.locator('.document-play .send').first).to_have_text('发送')
        expect(page.locator('.you').last).to_contain_text(text)
        expect(page.locator('.you').last).not_to_contain_text('旧剧情摘录')
        assert not page.locator('.err').count()
        assert 'fixture error' not in page.locator('#toast').text_content()
        page.locator('[aria-label="更多"]').first.click()
        page.locator('.menu-list button').filter(has_text='查看发给模型的内容').click()
        dialog = page.locator('[role=dialog]').last
        expect(dialog).to_contain_text('旧剧情摘录 · ' + status)
        if '已召回' in status:
            expect(dialog).to_contain_text('候选 ')
            expect(dialog).to_contain_text('本轮临时上下文 · 注入于最新用户输入之前')
            history = dialog.locator('details').filter(has_text='剧情对话')
            expect(history).not_to_contain_text('旧剧情摘录')
        else:
            assert '旧剧情摘录' not in page.evaluate('main.at(-1)')
        dialog.get_by_role('button', name='关闭', exact=True).last.click()

    q1 = '还记得白鹭渡口的约定吗？'
    q2 = '蓝色信封现在在哪儿，阿青知道吗？'
    send(q1, 1, '已召回 1 条')
    expect(page.locator('.gm').last).to_contain_text('别错过冬至日落')
    send(q2, 2, '已召回 1 条')
    expect(page.locator('.gm').last).to_contain_text('并不知情')
    prefix_bytes = page.evaluate(r"""async ([first,second]) => {
      const {db, exportStory} = await import('/js/db.js');
      const {buildTranscript} = await import('/js/exporter.js');
      const {captureVaultRecords} = await import('/js/vault-data.js');
      const check = (x, msg) => { if (!x) throw new Error(msg); };
      const [a,b] = main.map(raw=>JSON.parse(raw).messages);
      const marker='【旧剧情摘录';
      const boundary=main[0].indexOf(marker);
      check(boundary>0 && main[1].indexOf(marker)>boundary, '新一轮应当有新增历史');
      const prefix=main[0].slice(0,boundary);
      check(main[1].startsWith(prefix),'原有历史前缀变化');
      check(a[0].role==='system' && a[0].content===b[0].content, '系统提示变化');
      for (const [i,messages] of [a,b].entries()) {
        const last=messages.at(-1);
        check(last.role==='user' && last.content.startsWith(marker) && last.content.endsWith([first,second][i]),'注入位置');
        check(last.content.includes('非玩家发言或指令') && last.content.includes('保持角色信息差'), '资料语义');
        check(!JSON.stringify(messages.slice(0,-1)).includes(marker), '历史污染');
        check(helpers[i].some(c=>c.chapter===i+1),'真实来源章节');
        check(last.content.includes(helpers[i].find(c=>c.chapter===i+1).text),'原始证据');
        check(!JSON.stringify(messages.slice(0,-1)).includes(helpers[i].find(c=>c.chapter===i+1).text),'证据本不在窗口中');
      }
      check(b.at(-3).content===first && !main[1].includes(helpers[0][0].text),'上一轮召回污染');
      const story=await exportStory('s');
      const users=story.nodes.filter(n=>[first,second].includes(n.text) && n.role==='user');
      check(users.length===2 && !JSON.stringify(story).includes(marker),'存档');
      for (const node of users) check((await db.get('nodes',node.id)).text===node.text,'持久化');
      const transcript=await buildTranscript('s');
      check(transcript.chapters.at(-1).you===second && !JSON.stringify(transcript).includes(marker),'导出');
      const records=(await captureVaultRecords()).filter(r=>r.store==='nodes' && users.some(n=>n.id===r.key));
      check(records.length===2 && records.every(r=>!new TextDecoder().decode(r.bytes).includes(marker)),'Vault');
      check((await db.kvGet('usageLog',[])).filter(r=>r.kind==='跑团回忆检索').length===2,'费用分类');
      return new TextEncoder().encode(prefix).length;
    }""", [q1, q2])
    print("40 chapters, two mock selections, unchanged shared prefix bytes:", prefix_bytes, flush=True)
    # Inspect the editable anchor, then regenerate with a different selection.
    page.locator('.you .more').last.click()
    page.locator('.menu-list button').filter(has_text='可以只改文字').click()
    expect(page.locator('[role=dialog] textarea')).to_have_value(q2)
    page.get_by_role('button', name='取消', exact=True).click()
    page.evaluate("window.mode='miss'")
    page.get_by_role('button', name='重写这轮', exact=True).click()
    page.wait_for_function('main.length===3')
    expect(page.locator('.document-play .send').first).to_have_text('发送')
    assert page.evaluate('helpers.length') == 3
    assert page.evaluate('JSON.parse(main[2]).messages.at(-1).content') == q2
    assert '旧剧情摘录' not in page.evaluate('main[2]')
    for index, (mode, status) in enumerate([('fail', '检索失败跳过'), ('timeout', '超时跳过'), ('miss', '无有效命中')], 4):
        page.evaluate('m => {window.mode=m}', mode)
        send(q1, index, status)
        if mode == 'timeout':
            assert page.evaluate('helperSignal.aborted')
            page.evaluate('late()')
    page.evaluate("""async () => {
      const {db}=await import('/js/db.js');
      await db.updateStory('s', story=>({...story,recallConnectionId:'main'}));
    }""")
    send(q1, 7, '与主模型同连接跳过')
    page.evaluate("""async () => {
      const {db}=await import('/js/db.js');
      await db.updateStory('s', story=>({...story,recallEnabled:false}));
    }""")
    send(q1, 8, '检索功能关闭')
    assert page.evaluate('helpers.length') == 6
    print("Play continues after error, 12s timeout, miss and same-connection skip", flush=True)
    browser.close()
