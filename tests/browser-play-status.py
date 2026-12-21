"""Real play renderer + local synthetic SSE chunks. Serve on 127.0.0.1:8976."""
from shutil import which
from playwright.sync_api import expect, sync_playwright


def audit(page, width):
    page.goto("http://127.0.0.1:8976/index.html")
    page.evaluate(r"""async () => {
      const { db } = await import('/js/db.js');
      const { journal, chunks } = await import('/tests/play-status-fixture.js');
      const attack = '<img src="x" onerror="window.injected=true"><style>body{display:none}</style>';
      const liveJournal = journal.replace('(｡•́︿•̀｡)', '(´﹏`; )');
      const text = '<cot>校验：不在阅读页展示</cot>\n他把书翻到上次读过的那页。\n<XT>20:17</XT>\n<L_TXT>小雨|https://example.test/avatar.jpg|书找到了吗？</L_TXT>\n<R_TXT>我|b.png|找到了。</R_TXT>\n'+liveJournal+'\n<status>\n【好感度】80\n地点：季家卧室\n长字段：'+'W'.repeat(500)+'\n'+attack+'\n</status>\n【弹幕】\n溪水｜来啦！\n哈哈哈他怎么又猜错了！！｜小雨内心：差点露馅。\n再放大一点就能看清照片了快别把这张照片发到群聊里去啊！！｜来不及了！\n星光│出发吧。\n【选项】\nA. 回家\nB. 吃饭\nC. 阅读\nD. 休息';
      await db.put('stories',{id:'s',title:'季淮北',headId:'a',modules:{},cards:[],memEvery:0,options:true,danmu:true,connectionId:'test'});
      await db.putMany('nodes',[
        {id:'u',storyId:'s',parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
        {id:'a',storyId:'s',parentId:'u',role:'assistant',kind:'play',status:'done',createdAt:2,text}]);
      await db.put('connections',{id:'test',format:'openai',model:'demo',apiKey:'fake',baseUrl:'https://status.test/v1',stream:true});
      await db.kvSet('relay',{on:false});
      const realFetch = window.fetch;
      window.chunks = chunks;
      window.sends = 0;
      window.fetch = (url, init) => {
        if (!String(url).startsWith('https://status.test/')) return realFetch(url,init);
        const body = JSON.parse(init.body);
        if (!body.messages.some(m => m.role==='assistant' && m.content===(window.extraSource ?? text))) throw Error('历史原文改变');
        return new Response(new ReadableStream({start(controller) {
          window.sends++;
          const emit = s => controller.enqueue(new TextEncoder().encode('data: '+s+'\n\n'));
          window.piece = content => emit(JSON.stringify({choices:[{delta:{content}}]}));
          window.finish = () => {
            piece('\n[/MOYU_FINAL]');
            emit(JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]}));
            emit('[DONE]');
            controller.close();
          };
          piece('[MOYU_FINAL]\n# 下一章\n\n故事继续。\n');
        }}),{headers:{'content-type':'text/event-stream'}});
      };
      location.hash='#/play/s';
    }""")
    cards = page.locator('.gm .play-status')
    expect(cards).to_have_count(2)
    comments = page.locator('.gm .danmu .dm')
    expect(comments).to_have_count(4)
    expect(comments.locator('b')).to_have_text(['溪水:', '星光:'])
    expect(comments.nth(1)).to_have_attribute('data-viewer', '观众 02')
    expect(comments.nth(2)).to_have_attribute('data-viewer', '观众 03')
    expect(comments.nth(1)).to_have_text('哈哈哈他怎么又猜错了！！ 小雨内心：差点露馅。')
    expect(comments.nth(2)).to_contain_text('来不及了！')
    assert '｜' not in comments.nth(2).text_content()
    expect(page.locator('.gm')).to_contain_text('〔小雨〕书找到了吗？')
    expect(page.locator('.gm')).not_to_contain_text('avatar.jpg')
    expect(page.locator('.gm')).not_to_contain_text('校验：')
    assert not page.locator('.gm img').count()
    page.locator('.gm .danmu').evaluate('d => d.open = true')
    assert comments.nth(1).evaluate('el => getComputedStyle(el, "::before").content.includes("观众 02")')
    assert comments.evaluate_all('rows => rows.every(el => el.scrollWidth <= el.clientWidth + 1)')
    expect(page.locator('.gm [data-choice]')).to_have_count(4)
    expect(page.locator('.gm .no-opts')).to_have_count(0)
    expect(page.locator('.gm .play-status-preview').first).to_contain_text('(´﹏`; )')
    page.locator('[data-choice="C"]').click()
    expect(page.get_by_placeholder('自由输入…')).to_have_value('C')
    page.locator('[data-choice="C"]').click()
    expect(cards.first.locator('.play-status-body')).not_to_be_visible()
    preview = cards.first.locator('.play-status-preview')
    expect(preview).to_contain_text('晴热 / 花园角街619号出租屋客厅')
    for opened in (False, True):
        if opened:
            preview.click()
        assert preview.evaluate('''el => el.scrollWidth <= el.clientWidth + 1 &&
            el.scrollHeight <= el.clientHeight + 1 && el.closest("summary").scrollWidth <= el.closest("summary").clientWidth + 1'''), (width, opened)
    expect(cards.first.locator('.play-status-field')).to_have_count(7)
    expect(cards.first.get_by_role('progressbar', name='在意值')).to_have_attribute('value', '72')
    expect(cards.first.get_by_role('progressbar', name='真心值')).to_have_attribute('value', '41.25')
    expect(cards.first.locator('.journal-balance')).to_contain_text('¥19,108')
    expect(cards.first.locator('.journal-excerpt')).to_contain_text('雨落在檐上')
    expect(cards.first.locator('li')).to_have_count(3)
    expect(cards.last.locator('.play-status-body')).not_to_be_visible()
    cards.last.locator("summary").click()
    expect(cards.first.locator('.play-status-body')).to_be_visible()
    assert not page.evaluate('window.injected')
    assert not cards.locator('img,style,script').count()
    assert page.evaluate("""() => [...document.querySelectorAll('.play-status, .play-status-body, .document-play .scroll')]
      .every(e => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth)""")
    cards.last.locator("summary").click()
    cards.first.locator("summary").press("Enter")
    expect(cards.first.locator('.play-status-body')).not_to_be_visible()
    if width != 390:
        return

    next_turn = page.locator(".gm").last
    go = page.get_by_role("button", name="继续", exact=True)
    go.click()
    expect(next_turn).to_contain_text("故事继续。")
    for i in range(6):
        page.evaluate("""async i => {
          piece(chunks[i]);
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        }""", i)
        assert "<ca" not in next_turn.text_content() and "{{" not in next_turn.text_content()
        if 0 < i < 5:
            expect(next_turn.locator('.play-status-wait')).to_be_visible()
            expect(next_turn.locator('.play-status')).to_have_count(0)
    expect(next_turn.locator('.play-status')).to_have_count(1)
    expect(next_turn.locator('.play-status-wait')).to_have_count(0)
    next_turn.locator('summary').click()
    page.evaluate("piece('\\n后续文字。')")
    expect(next_turn).to_contain_text("后续文字。")
    expect(next_turn.locator('.play-status-body')).to_be_visible()
    page.evaluate('finish()')
    expect(go).to_be_enabled()
    expect(next_turn.locator('.play-status-body')).to_be_visible()
    go.click()
    page.wait_for_function('sends === 2')
    page.evaluate("piece('<cat>\\n[Intro]{{测试}}')")
    expect(next_turn.locator('.play-status-wait')).to_be_visible()
    page.evaluate('finish()')
    expect(go).to_be_enabled()
    expect(next_turn.locator('.play-status-wait')).to_have_count(0)
    expect(next_turn).to_contain_text('<cat>\n[Intro]{{测试}}')


def audit_extra(page, width):
    page.evaluate(r"""async () => {
      const { db } = await import('/js/db.js');
      const { journal } = await import('/tests/play-status-fixture.js');
      window.extraSource = '# 番外 · 夏夜\n\n门口只剩下路灯的光。\n\n' + journal
        .replace('[Bars|{{72}}|{{41.25}}]', '[Bars|4|14]')
        .replace('花园角街619号出租屋客厅', '花园角街619号37栋4楼102室次卧门口');
      await db.put('extras', {id:'ex',storyId:'s',anchorId:'a',anchorNo:1,connectionId:'test',cur:0,
        versions:[{text:extraSource, status:'done',layoutVersion:1}]});
      location.hash='#/extra/s/ex';
    }""")
    reader = page.locator('.document-extra')
    cards = reader.locator('.play-status')
    expect(cards).to_have_count(1)
    expect(reader.locator('.gm')).not_to_contain_text('<cat>')
    expect(cards.locator('.play-status-body')).not_to_be_visible()
    expect(cards.locator('summary')).to_contain_text('102室次卧门口')
    cards.locator('summary').click()
    expect(cards.get_by_role('progressbar', name='在意值')).to_have_attribute('value', '4')
    expect(cards.get_by_role('progressbar', name='真心值')).to_have_attribute('value', '14')
    assert reader.locator('.scroll, .play-status, .play-status-preview, .play-status-body').evaluate_all(
        'els => els.every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth)')
    reader.get_by_role('button', name='原文', exact=True).click()
    expect(cards).to_have_count(0)
    assert reader.locator('.extra-raw').text_content() == page.evaluate('extraSource')
    reader.get_by_role('button', name='排版', exact=True).click()
    expect(cards.locator('.play-status-body')).to_be_visible()
    if width != 390:
        return
    page.evaluate('window.sends = 0')
    resume = reader.get_by_role('button', name='接着当前版本写', exact=True)
    resume.click()
    page.wait_for_function('sends === 1')
    page.evaluate("piece('<cat>\\n[Intro]{{测试}}')")
    expect(reader.locator('.play-status-wait')).to_be_visible()
    expect(reader.locator('.gm')).not_to_contain_text('<cat>')
    page.evaluate("piece('</cat>')")
    expect(cards).to_have_count(2)
    expect(cards.first.locator('.play-status-body')).to_be_visible()
    expect(cards.last.locator('.play-status-body')).not_to_be_visible()
    page.evaluate("piece('<cat>\\n[Intro]{{未写完}}')")
    expect(reader.locator('.play-status-wait')).to_be_visible()
    page.evaluate('finish()')
    expect(resume).to_be_visible()
    expect(reader.locator('.play-status-wait')).to_have_count(0)
    expect(reader.locator('.gm')).to_contain_text('<cat>\n[Intro]{{未写完}}')


def audit_metrics(page, canteen=False):
    page.evaluate(r"""async canteen => {
      const { db } = await import('/js/db.js');
      const { dynamicJournal, canteenJournal } = await import('/tests/play-status-fixture.js');
      const text = canteen ? canteenJournal : dynamicJournal;
      const a = await db.get('nodes', 'a');
      await db.put('nodes', {...a, text});
      const story = await db.get('stories', 's');
      await db.put('stories', {...story,headId:'a'});
      await db.put('extras',{id:'metrics',storyId:'s',cur:0,
        versions:[{text,status:'done',layoutVersion:1}]});
    }""", canteen)
    for route, scope in [('#/play/s','.document-play'), ('#/extra/s/metrics','.document-extra')]:
        page.evaluate('route => location.hash=route', route)
        card = page.locator(scope + ' .play-status').filter(has=page.locator('.journal-metrics'))
        expect(card).to_have_count(1)
        card.locator('summary').click()
        expect(card.locator('.journal-reason')).to_have_count(3)
        expect(card.locator('.journal-words')).to_have_count(3)
        expect(card.locator('.journal-ledger')).to_have_count(0)
        expect(card.locator('li')).to_have_count(3)
        expected = [('好感度', '38'), ('掌控欲', '76'), ('口是心非', '85')] if canteen else [
            ('好感度', '35'), ('逗弄欲', '70'), ('期待感', '60')]
        if canteen:
            expect(card.locator('.journal-excerpt')).to_have_text('一日不见，如三月兮。')
            expect(card.locator('.journal-metrics')).not_to_contain_text('#')
        for name, value in expected:
            expect(card.get_by_role('progressbar', name=name)).to_have_attribute('value', value)
        assert card.evaluate('el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth')


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=which('chromium'))
    for width in [390, 375, 320, 430, 1440]:
        with browser.new_context(viewport={'width': width, 'height': 844}, is_mobile=width < 600,
                                 has_touch=width < 600, service_workers='block') as context:
            tab = context.new_page()
            tab.set_default_timeout(8000)
            audit(tab, width)
            audit_extra(tab, width)
            audit_metrics(tab)
            audit_metrics(tab, canteen=True)
            print(width, "px play and extra status cards OK", flush=True)
    browser.close()
