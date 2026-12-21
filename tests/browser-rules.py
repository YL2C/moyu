"""Play shortcuts, rule entry points and touch targets. Serve the repository on localhost:8976."""
from shutil import which

from playwright.sync_api import expect, sync_playwright


def audit(page, touch):
    page.set_default_timeout(10000)
    page.goto("http://127.0.0.1:8976/index.html")
    page.evaluate(r"""async () => {
      const { db } = await import('/js/db.js');
      const rule = {id:'core', pack:'shared', name:'3. 核心', text:'原有正文', mode:'always'};
      await db.kvSet('modules', [rule, {...rule, id:'long', name:'0. 使用说明：独立文风，只借节奏、密度与知觉顺序'}]);
      await db.kvSet('packs',[{id:'shared',name:'金鱼灯',kind:'preset'}]);
      await db.put('stories',{id:'s',title:'港口与旧城的夜晚',world:'码头',rules:'故事规则',
        headId:'a',danmu:true,options:true,memEvery:0,cards:[],modules:{core:true,long:false,local:false},packs:[{id:'p',name:'旧城世界书',kind:'worldbook'}],
        localModules:[{id:'local',pack:'p',name:'关于住址',mode:'keyword',keywords:'旧城、住址',text:'灯塔旁'}]});
      await db.putMany('nodes', [
        {id:'u',storyId:'s',parentId:null,role:'user',kind:'start',text:'开始',createdAt:1},
        {id:'a',storyId:'s',parentId:'u',role:'assistant',kind:'play',status:'done',createdAt:2,
         text:'# 暮色中的码头\n\n潮水拍打石阶。旧城的灯亮了，邮船慢慢靠岸。\n\n【弹幕】\n潮声：信里写了什么？\n\n【选项】\nA. 去码头接人\nB. 在茶馆等候\nC. 打开那封信\nD. 去灯塔找守夜人'}]);
      location.hash='#/play/s';
    }""")
    def press(locator):
        locator.tap() if touch else locator.click()

    def label(node, text):
        return node.get_by_role("button", name=text, exact=True)

    def fits(locator):
        assert locator.evaluate("e => e.scrollWidth <= e.clientWidth + 1"), locator.inner_text()

    def change(field, text):
        dialog.get_by_label(field, exact=True).fill(text)
        press(label(dialog, "保存"))
        expect(dialog).to_have_count(0)

    trigger = label(page, "游玩快捷菜单")
    nav = page.locator(".play-tools-panel")
    danmu = nav.get_by_role("switch", name="弹幕")
    ooc = page.get_by_role("switch", name="出戏")
    expect(trigger).to_be_visible()
    expect(ooc).to_be_visible()
    expect(label(page, "继续")).to_be_visible()
    expect(page.locator(".story-shortcuts")).to_have_count(0)
    fits(page.locator(".document-play .topbar"))
    press(trigger)
    expect(nav).to_be_visible()
    expect(nav.locator("button")).to_have_count(4)
    expect(nav.locator(".play-tools-value")).to_have_text("金鱼灯")
    expect(danmu).to_have_attribute("aria-checked", "true")
    fits(nav)
    def check_bounds():
        rect = nav.bounding_box()
        assert rect["x"] >= 0 and rect["x"] + rect["width"] <= page.viewport_size["width"]
        assert rect["y"] >= 0 and rect["y"] + rect["height"] < trigger.bounding_box()["y"]
    check_bounds()
    if page.viewport_size["width"] == 375:
        # A short viewport must leave the trigger in place and let the menu scroll.
        initial = page.viewport_size
        page.set_viewport_size({"width": 375, "height": 330})
        expect(nav).to_be_in_viewport(ratio=1)
        check_bounds()
        assert nav.evaluate("e => e.scrollHeight > e.clientHeight")
        page.set_viewport_size(initial)
        expect(label(nav, "规则")).to_be_in_viewport()
    press(trigger)
    expect(nav).to_be_hidden()
    press(trigger)
    page.keyboard.press("Escape")
    expect(nav).to_be_hidden()
    expect(trigger).to_be_focused()

    # Use coordinates so a click-through bug would hit the actual choice or rewrite button.
    page.evaluate("""() => {
      window.underClicks = 0;
      document.querySelectorAll('.options button, .turn .btn').forEach(b =>
        b.addEventListener('click', () => window.underClicks++, true));
    }""")
    # Leave scroll space below the last turn so even the rewrite action can sit above the menu.
    page.locator(".document-play .feed").evaluate("e => e.style.paddingBottom = '55vh'")
    for target in [page.locator('[data-choice="A"]'), label(page, "重写这轮")]:
        target.evaluate("e => e.scrollIntoView({block:'center'})")
        press(trigger)
        box = target.bounding_box()
        x, y = box["x"] + box["width"] - 12, box["y"] + box["height"]/2
        assert page.evaluate("([x,y])=>document.elementFromPoint(x,y).matches('.play-tools-shield')", [x,y])
        if touch:
            page.touchscreen.tap(x,y)
        else:
            page.mouse.click(x,y)
        expect(nav).to_be_hidden()
        assert page.evaluate("window.underClicks") == 0
    page.locator(".document-play .feed").evaluate("e => e.style.removeProperty('padding-bottom')")
    press(trigger)
    press(danmu)
    expect(danmu).to_have_attribute("aria-checked", "false")
    expect(page.locator(".danmu")).to_have_count(0)
    expect(nav).to_be_visible()
    press(nav.locator('[aria-haspopup="dialog"]'))
    expect(nav).to_be_hidden()
    select = page.get_by_label("主文风")
    expect(select).to_have_value("shared")
    select.select_option("")
    press(label(page.get_by_role("dialog"), "保存"))
    expect(select).to_have_count(0)
    press(trigger)
    expect(nav.locator(".play-tools-value")).to_have_text("关")
    press(nav.locator('[aria-haspopup="dialog"]'))
    select.select_option("shared")
    press(label(page.get_by_role("dialog"), "保存"))
    expect(select).to_have_count(0)
    press(trigger)
    expect(nav.locator(".play-tools-value")).to_have_text("金鱼灯")
    press(label(nav, "世界观设定"))
    tabs = page.locator(".story-tabs")
    expect(label(tabs, "世界设定")).to_have_attribute("aria-current", "page")
    setting = page.locator(".story-settings .switch-row").filter(has_text="弹幕")
    expect(setting.locator("input")).not_to_be_checked()
    press(setting.locator(".switch span"))
    press(label(page.locator(".story-settings .topbar"), "返回"))
    press(ooc)
    expect(page.locator(".ooc-panel")).to_be_visible()
    press(ooc)
    press(trigger)
    expect(danmu).to_have_attribute("aria-checked", "true")
    expect(page.locator(".danmu")).to_have_count(1)
    press(label(nav, "规则"))
    expect(label(tabs, "规则")).to_have_attribute("aria-current", "page")
    dialog = page.locator(".rule-editor")
    shared = page.locator('[data-rule-id="core"]')
    local = page.locator('[data-rule-id="local"]')
    press(page.locator('[data-source="shared"] .rule-pack > summary'))
    expect(shared).to_be_visible()
    fits(page.locator(".story-settings .scroll"))
    select = shared.locator(".rule-select input")
    toggle = shared.locator(".switch input")
    press(shared.locator(".rule-select"))
    expect(select).to_be_checked()
    expect(toggle).to_be_checked()
    expect(dialog).to_have_count(0)
    press(shared.locator(".switch span"))
    expect(toggle).not_to_be_checked()
    expect(select).to_be_checked()
    expect(dialog).to_have_count(0)
    press(shared.locator(".switch span"))
    press(shared.locator(".rule-content span"))
    expect(dialog.locator("textarea").first).to_have_value("原有正文")
    fits(dialog)
    change("名字", "核心改名")
    expect(shared).to_contain_text("核心改名")
    expect(select).to_be_checked()
    expect(toggle).to_be_checked()
    press(shared.locator(".rule-content small"))
    change("规则正文（发给模型）", "最新的规则正文")
    expect(shared).to_contain_text("7 字")
    press(page.locator('[data-source="story"] .rule-pack > summary'))
    expect(local).to_have_count(1)
    fits(local)
    fits(page.locator(".story-settings .scroll"))
    press(local.locator(".rule-content small"))
    change("关键词", "灯塔、旧城")
    expect(local).to_contain_text("灯塔、旧城")
    expect(local.locator(".switch input")).not_to_be_checked()
    expect(local.locator(".rule-select input")).not_to_be_checked()
    expect(tabs).to_be_in_viewport()
    press(label(page, "管理分组和批量删除"))
    expect(page.locator("#sec-modules")).to_be_visible()
    for row, text in [(shared, "最新的规则正文"), (local, "灯塔旁")]:
        press(row.locator("xpath=ancestor::details[1]/summary"))
        press(label(row, "编辑"))
        expect(dialog.locator("textarea").first).to_have_value(text)
        if row == shared:
            expect(dialog.get_by_label("名字", exact=True)).to_have_value("核心改名")
            press(label(dialog, "取消"))
        else:
            expect(dialog.get_by_label("关键词", exact=True)).to_have_value("灯塔、旧城")
            change("名字", "新的住址")
    page.evaluate("history.back()")
    expect(tabs).to_be_visible()
    press(page.locator('[data-source="story"] .rule-pack > summary'))
    expect(local).to_contain_text("新的住址")
    assert page.evaluate("""async () => {
      const {db}=await import('/js/db.js');
      const s=await db.get('stories','s');
      return [s.modules,s.localModules.map(m=>[m.id,m.pack]),(await db.kvGet('modules')).map(m=>[m.id,m.pack])];
    }""") == [{"core": True, "long": False, "local": False}, [["local", "p"]], [["core", "shared"], ["long", "shared"]]]


    # Whole group, a single editable draft and a checked subset use independent local IDs.
    group = page.locator('[data-source="shared"] .rule-pack')
    press(group.locator("summary"))
    press(label(group, "复制整组到本故事"))
    copy_sheet = page.get_by_role("dialog").last
    fits(copy_sheet)
    expect(copy_sheet.get_by_label("改用副本")).not_to_be_checked()
    press(label(copy_sheet, "确认复制"))
    copied = page.locator('.story-imports .rule-pack[open]')
    expect(copied.locator('.rule-row')).to_have_count(2)
    expect(copied.locator('.switch input:checked')).to_have_count(0)
    expect(shared.locator('.switch input')).to_be_checked()
    fits(copied)
    press(group.locator("summary"))
    press(shared.locator(".rule-content"))
    dialog.get_by_label("规则正文（发给模型）", exact=True).fill("只留在这座旧城")
    press(label(dialog, "复制到本故事"))
    press(label(copy_sheet, "取消"))
    expect(dialog.get_by_label("规则正文（发给模型）", exact=True)).to_have_value("只留在这座旧城")
    press(label(dialog, "复制到本故事"))
    press(copy_sheet.locator('.switch span'))
    press(label(copy_sheet, "确认复制"))
    expect(dialog.locator('.rule-source')).to_have_text("仅用于当前故事")
    expect(dialog.get_by_label("规则正文（发给模型）", exact=True)).to_have_value("只留在这座旧城")
    change("名字", "港口的核心")
    expect(shared.locator(".switch input")).not_to_be_checked()
    expect(copied.locator(".rule-row .switch input")).to_be_checked()
    expect(copied).to_contain_text("港口的核心")
    fits(page.locator(".story-settings .scroll"))
    press(group.locator("summary"))
    press(group.locator('[data-rule-id="long"] .rule-select'))
    press(label(group, "复制本组所选 1 条到本故事"))
    press(label(copy_sheet, "确认复制"))
    expect(dialog.locator('.rule-source')).to_have_text("仅用于当前故事")
    press(label(dialog, "取消"))
    expect(copied.locator(".rule-row")).to_have_count(1)
    assert page.evaluate("""async () => {
      const {db}=await import('/js/db.js');
      const s=await db.get('stories','s');
      const global = await db.kvGet('modules');
      return [global[0].text, s.localModules.map(m=>m.text), new Set(s.localModules.map(m=>m.id)).size];
    }""") == ["最新的规则正文", ["灯塔旁", "最新的规则正文", "原有正文", "只留在这座旧城", "原有正文"], 5]


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=which("chromium"))
    for width in [390, 320, 375, 430, 1440]:
        touch = width < 600
        profile = pw.devices["iPhone 13" if touch else "Desktop Safari"].copy()
        profile.update(viewport={"width": width, "height": 844 if touch else 900}, service_workers="block")
        with browser.new_context(**profile) as context:
            page = context.new_page()
            audit(page, touch)
            print("Chromium", width, "touch" if touch else "mouse", "OK", flush=True)
    browser.close()
