"""Rule entry points and touch targets. Serve the repository on localhost:8976."""
from shutil import which

from playwright.sync_api import expect, sync_playwright


def audit(page, touch):
    page.set_default_timeout(5000)
    page.goto("http://127.0.0.1:8976/index.html")
    page.evaluate("""async () => {
      const { db } = await import('/js/db.js');
      const rule = {id:'core', pack:'shared', name:'3. 核心', text:'原有正文', mode:'always'};
      await db.kvSet('modules', [rule, {...rule, id:'long', name:'0. 使用说明：独立文风，只借节奏、密度与知觉顺序'}]);
      await db.kvSet('packs',[{id:'shared',name:'金鱼灯',kind:'preset'}]);
      await db.put('stories',{id:'s',title:'港口与旧城的夜晚',world:'码头',rules:'故事规则',
        cards:[],modules:{core:true,local:false},packs:[{id:'p',name:'旧城世界书',kind:'worldbook'}],
        localModules:[{id:'local',pack:'p',name:'关于住址',mode:'keyword',keywords:'旧城、住址',text:'灯塔旁'}]});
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

    nav = page.locator(".story-shortcuts")
    expect(nav).to_be_visible()
    fits(page.locator(".document-play .topbar"))
    press(label(nav, "世界设定"))
    tabs = page.locator(".story-tabs")
    expect(label(tabs, "世界设定")).to_have_attribute("aria-current", "page")
    press(label(page.locator(".story-settings .topbar"), "返回"))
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
    }""") == [{"core": True, "local": False}, [["local", "p"]], [["core", "shared"], ["long", "shared"]]]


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
