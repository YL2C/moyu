"""Touch regression. Serve the repository at 127.0.0.1:8976 and run with Playwright."""

from shutil import which

from playwright.sync_api import expect, sync_playwright


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=which("chromium"))
    page = browser.new_page(viewport={"width": 390, "height": 700}, is_mobile=True, has_touch=True)
    page.goto("http://127.0.0.1:8976/index.html")
    space_id, contact_id = page.evaluate("""async () => {
      const { db } = await import('/js/db.js');
      const { createPhoneContextAdapter } = await import('/js/phone/context-adapter.js');
      const { createPhoneStorageAdapter } = await import('/js/phone/storage-adapter.js');
      const storyId = 'picker-touch';
      await db.put('stories', { id: storyId, title: '海港', protagonist: { name: '我' },
        cards: [{ id: 'blue', name: '阿蓝' }], connectionId: 'picker-a' });
      for (const key of ['A', 'B']) await db.put('connections', {
        id: 'picker-' + key.toLowerCase(), name: '线路 ' + key, model: 'picker-' + key,
        apiKey: 'test-key', format: 'openai', baseUrl: 'https://picker.example/v1',
      });
      const context = createPhoneContextAdapter();
      const storage = createPhoneStorageAdapter({ context });
      const id = await storage.warmSpace({ hostStoryId: storyId });
      await storage.syncHostContacts(await storage.readSpace(id));
      const contact = (await storage.list('contact', { spaceId: id })).items.find(row => row.displayName === '阿蓝');
      storage.dispose();
      document.addEventListener('pointerdown', event => {
        const option = event.target.closest('.phone-picker-options button');
        if (option && event.pointerType === 'touch') {
          const trigger = option.closest('.phone-picker').querySelector('.phone-picker-current');
          window.pickerTouches = (window.pickerTouches || 0) + 1;
          // Safari can blur without a related target before the touch click.
          trigger.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
        }
      }, true);
      location.hash = '#/phone/' + storyId;
      return [id, contact.id];
    }""")

    def tap(name, scope=page):
        scope.get_by_role("button", name=name, exact=True).tap()

    def choose(label, option, value):
        trigger = page.get_by_role("button", name="选择" + label, exact=True)
        trigger.tap()
        menu = page.get_by_role("listbox", name=label, exact=True)
        expect(menu).to_be_visible()
        before = page.evaluate("window.pickerTouches || 0")
        choice = menu.get_by_role("option", name=option, exact=True)
        expect(choice).to_have_attribute("type", "button")
        choice.tap()
        assert page.evaluate("window.pickerTouches") == before + 1
        expect(trigger).to_contain_text(option)
        expect(trigger).to_have_attribute("aria-expanded", "false")
        expect(page.locator(f'select[aria-label="{label}"]')).to_have_value(value)

    def resolved(thread_id=None):
        return page.evaluate("""async args => {
          const { createPhoneApiAdapter } = await import('/js/phone/api-adapter.js');
          const result = await createPhoneApiAdapter().resolveConnection(args);
          return [result.connection.id, result.source];
        }""", {"spaceId": space_id, "threadId": thread_id})

    def home():
        page.locator(".moyu-phone-home").tap()

    tap("设置")
    choose("Phone 默认模型/线路", "线路 A · picker-A", "picker-a")
    choose("Phone 默认模型/线路", "线路 B · picker-B", "picker-b")
    tap("保存 Phone 线路")
    expect(page.get_by_text("当前线路 · 线路 B · picker-B", exact=True)).to_be_visible()
    tap("返回手机桌面", page.locator(".settings-app"))
    tap("设置")
    expect(page.get_by_role("button", name="选择Phone 默认模型/线路")).to_contain_text("线路 B · picker-B")
    assert resolved() == ["picker-b", "phone"]

    choose("生图供应商", "OpenAI 兼容", "openai")
    page.get_by_role("textbox", name="生图模型名").fill("image-picker")
    page.get_by_label("生图 API Key", exact=True).fill("image-test-key")
    tap("保存本机生图配置")
    expect(page.get_by_text("已保存本机生图配置", exact=True)).to_be_visible()
    tap("返回手机桌面", page.locator(".settings-app"))
    tap("设置")
    expect(page.get_by_role("button", name="选择生图供应商")).to_contain_text("OpenAI 兼容")
    expect(page.get_by_role("textbox", name="生图模型名")).to_have_value("image-picker")

    counts = page.get_by_role("button", name="选择微博刷新条数")
    counts.tap()
    menu = page.get_by_role("listbox", name="微博刷新条数")
    expect(menu).to_be_visible()
    menu.scroll_into_view_if_needed()
    bounds = menu.bounding_box()
    x, y = bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] - 30
    touch = page.context.new_cdp_session(page)
    touch.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    for step in range(1, 7):
        touch.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x, "y": y - step * 14}]})
    touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    expect(menu).to_be_visible()
    page.wait_for_function("document.querySelector('[role=listbox]:not([hidden])').scrollTop > 0")
    expect(page.locator('select[aria-label="微博刷新条数"]')).to_have_value("4")
    menu.evaluate("""menu => new Promise(resolve => {
      let prior = menu.scrollTop, stable = 0;
      function sample() {
        const offset = menu.scrollTop;
        stable = offset === prior ? stable + 1 : 0;
        prior = offset;
        if (stable >= 6) resolve(); else requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    })""")
    page.locator(".settings-app h1").tap()
    expect(menu).to_have_count(0)
    counts.tap()
    expect(menu).to_be_visible()
    page.evaluate("location.hash = '#/'")
    expect(menu).to_have_count(0)
    page.evaluate("location.hash = '#/phone/picker-touch'")

    tap("微信")
    tap("通讯录")
    tap("阿蓝")
    choose("使用模型/线路", "线路 A · picker-A", "picker-a")
    tap("保存联系人")
    tap("阿蓝")
    expect(page.locator('select[aria-label="使用模型/线路"]')).to_have_value("picker-a")
    tap("发消息")
    expect(page.locator('[data-wechat-page="chat"]')).to_be_visible()
    thread_id, participant_id = page.evaluate("""async spaceId => {
      const { db } = await import('/js/db.js');
      const { recordPrefix } = await import('/js/phone/model.js');
      const { items } = await db.kvPrefixPage(recordPrefix('thread', spaceId));
      return [items[0][1].id, items[0][1].memberIds.find(id => id !== items[0][1].ownerIdentityId)];
    }""", space_id)
    assert participant_id == contact_id
    assert resolved(thread_id) == ["picker-a", "contact"]
    tap("聊天资料")
    choose("使用模型/线路", "线路 B · picker-B", "picker-b")
    tap("保存聊天资料")
    tap("聊天资料")
    expect(page.locator('select[aria-label="使用模型/线路"]')).to_have_value("picker-b")
    assert resolved(thread_id) == ["picker-b", "thread"]

    home()
    expect(page.locator(".phone-picker-options")).to_have_count(0)
    print("通过：默认线路与实际解析、生图供应商和模型、菜单触摸滚动及退出、联系人与会话线路覆盖。")
    browser.close()
