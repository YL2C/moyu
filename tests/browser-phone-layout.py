"""Phone headers, stored nicknames and session images. Serve repo on localhost:8976."""

from collections import Counter
from pathlib import Path
from shutil import which

from playwright.sync_api import expect, sync_playwright


def audit(page, width):
    gets = Counter()

    def media(route):
        gets[route.request.url] += 1
        route.fulfill(path=Path(__file__).resolve().parents[1] / "assets/phone/wechat.png",
                      content_type="image/png", headers={"Access-Control-Allow-Origin": "*"})

    page.route("https://media.test/media/assets/*", media)
    page.goto("http://127.0.0.1:8976/index.html")
    page.evaluate("""async () => {
      const { db, phoneMediaLocal } = await import('/js/db.js');
      const { createPhoneContextAdapter } = await import('/js/phone/context-adapter.js');
      const { createPhoneStorageAdapter } = await import('/js/phone/storage-adapter.js');
      const { parseCommunityBatch } = await import('/js/phone/community-service.js');
      const storyId = 'phone-layout';
      await db.put('stories', { id: storyId, title: '海港', protagonist: { name: '我' }, cards: [] });
      await phoneMediaLocal.put({ url: 'https://media.test', token: 'm'.repeat(40) });
      const storage = createPhoneStorageAdapter({ context: createPhoneContextAdapter() });
      const spaceId = await storage.warmSpace({ hostStoryId: storyId });
      const identity = storage.getSpace(spaceId).phoneIdentityId;
      await storage.put('contact', { schemaVersion: 1, spaceId, id: 'friend', sourceType: 'custom', displayName: '小林' });
      const thread = await storage.ensurePrivateThread(spaceId, 'friend');
      const photo = id => ({ type: 'image', assetId: String(id).repeat(48), description: '海边', generationStatus: 'ready' });
      await storage.appendMessage({ schemaVersion: 1, id: 'photo', threadId: thread.id, senderId: 'friend',
        spaceId, type: 'image', direction: 'incoming', origin: 'reply', status: 'done', createdAt: Date.now(), media: [photo(4)] });
      for (const [i, platform] of ['rednote', 'weibo', 'moments'].entries()) {
        const batchId = 'layout-' + platform;
        const data = parseCommunityBatch(JSON.stringify({posts: [{
          author: { nickname: '船长' }, title: '海风', text: '去看海', topics: ['海风'], commentCount: '12',
          comments: [{authorId: 'npc_99', author: '沙滩漫步', text: '一起去'}]
        }]}), { platform, batchId });
        data.posts[0][platform === 'rednote' ? 'gallery' : 'media'] = [photo(i + 1)];
        await storage.putCommunityBatch({ spaceId, identity, platform, batchId, ...data });
      }
      for (let i = 1; i <= 20; i++)
        await storage.put('post', { schemaVersion: 1, spaceId, platform: 'moments', author: 'friend',
          text: '旧动态 ' + i, id: 'older-' + i, createdAt: i });
      storage.dispose();
      location.hash = '#/phone/' + storyId;
    }""")

    def tap(name):
        page.get_by_role("button", name=name, exact=True).tap()

    def home():
        page.locator(".moyu-phone-home").tap()

    def check(title):
        h = page.locator(".moyu-phone-root header h1")
        expect(h).to_have_text(title)
        metrics = h.evaluate("""h => {
          const header = h.closest('header'), bar = header.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(h);
          const rect = range.getBoundingClientRect();
          const buttons = [...header.querySelectorAll('button')].map(b => b.getBoundingClientRect()).filter(b => b.width);
          return [(rect.left + rect.right - bar.left - bar.right) / 2,
            Math.max(...buttons.map(b => b.y + b.height/2))-Math.min(...buttons.map(b => b.y + b.height/2)),
            header.scrollWidth - header.clientWidth];
        }""")
        offset, vertical, overflow = metrics
        assert abs(offset) < 0.5 and vertical < 0.5 and overflow == 0, (width, title, metrics)
        assert h.evaluate("h => h.scrollWidth <= h.clientWidth")

    def names(owner, comment):
        expect(page.locator(owner).first).to_contain_text("船长")
        expect(page.locator(comment)).to_have_text("沙滩漫步")

    def photo(selector, cached=False):
        image = page.locator(selector + " img")
        expect(image).to_have_count(1)
        expect(image).to_have_attribute("loading", "eager" if cached else "lazy")
        page.wait_for_function("s => document.querySelector(s)?.naturalWidth > 0", arg=selector + " img")
        assert image.evaluate('''image => !image.parentElement.textContent.trim() &&
          image.getBoundingClientRect().width > 0 && image.getBoundingClientRect().height > 0''')

    tap("小红书")
    check("小红书")
    photo(".rn-card-photo")
    tap("查看笔记 海风")
    check("笔记详情")
    photo(".rn-slide", True)
    names(".rn-owner", ".rn-comment-name")
    expect(page.locator(".rn-comments-title")).to_have_text("共 12 条评论")
    tap("写评论")
    page.get_by_label("评论内容").fill("明天去")
    tap("发送评论")
    expect(page.locator(".rn-comments-title")).to_have_text("共 13 条评论")
    expect(page.get_by_role("button", name="查看评论")).to_have_text("13")
    tap("小红书返回")
    photo(".rn-card-photo", True)
    home()
    tap("微博")
    check("微博")
    photo(".weibo-post-images")
    tap("打开微博")
    page.locator(".weibo-comment-thread").wait_for()
    check("微博")
    photo(".weibo-post-images", True)
    names(".weibo-post-blogger", ".weibo-thread-row b")
    tap("#海风#")
    check("#海风#")
    photo(".weibo-post-images", True)
    home()
    tap("微信")
    page.locator(".chat-item").tap()
    check("小林")
    photo(".wechat-photo-message")
    tap("微信内返回")
    page.locator(".chat-item").tap()
    photo(".wechat-photo-message", True)
    tap("微信内返回")
    tap("发现")
    tap("朋友圈")
    check("朋友圈")
    photo(".moment-images")
    tap("微信内返回")
    tap("朋友圈")
    photo(".moment-images", True)
    names(".moment-author", ".comment-author")
    tap("查看更多动态")
    older = page.locator('[data-post-id="older-1"]')
    older.get_by_role("button", name="动态操作").tap()
    older.get_by_role("button", name="点赞").tap()
    expect(older.locator(".like-names")).to_contain_text("我")
    older.scroll_into_view_if_needed()
    assert older.evaluate('''el => el.getBoundingClientRect().bottom <=
        document.querySelector(".moyu-phone-home").getBoundingClientRect().top + 1''')
    assert len(gets) == 4 and set(gets.values()) == {1}, gets
    home()
    tap("设置")
    check("设置")
    tap("保存本机生图配置")
    banner = page.locator('.settings-app .phone-feedback[data-error="true"]')
    expect(banner).to_contain_text("API Key")
    expect(banner).to_be_in_viewport()
    expect(page.get_by_role("button", name="保存本机生图配置")).to_be_enabled()
    tap("关闭提示")
    tap("全局联系人管理")
    check("全局联系人管理")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=which("chromium"))
    for width in (375, 390, 430):
        with browser.new_context(viewport={"width": width, "height": 844}, is_mobile=True, has_touch=True) as context:
            page = context.new_page()
            page.set_default_timeout(5000)
            audit(page, width)
            print(f"{width}px headers, comments, session images, pagination and settings passed")
    browser.close()
