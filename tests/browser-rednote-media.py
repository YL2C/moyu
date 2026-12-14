"""Exercise Rednote on Chromium with real TLS media routes, disk files and IndexedDB."""
import re
import subprocess
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import which
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
TOKEN = "media-e2e-token".ljust(40, "x")


class Site(SimpleHTTPRequestHandler):
    def __init__(self, *args):
        super().__init__(*args, directory=str(ROOT))

    def log_message(self, *_):
        pass


with TemporaryDirectory() as temporary, ThreadingHTTPServer(("127.0.0.1", 0), Site) as site:
    directory = Path(temporary)
    key, cert, media_dir = directory / "key.pem", directory / "cert.pem", directory / "media"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=127.0.0.1", "-keyout", str(key), "-out", str(cert)],
                   check=True, capture_output=True)
    origin = f"http://127.0.0.1:{site.server_port}"
    threading.Thread(target=site.serve_forever, daemon=True).start()
    with subprocess.Popen(["node", str(ROOT / "tests/fixtures/rednote-media.mjs"), str(media_dir), str(key),
                           str(cert), origin, TOKEN], stdout=subprocess.PIPE, text=True) as server:
        try:
            endpoint = f"https://127.0.0.1:{int(server.stdout.readline())}"
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(executable_path=which("chromium"))
                page = browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
                                        ignore_https_errors=True)
                reads, generations = [], []

                def count(request):
                    path = urlsplit(request.url).path
                    if request.method == "GET" and path.startswith("/media/assets/"):
                        reads.append(path.rsplit("/", 1)[-1])
                    if request.method == "POST" and path == "/v1/images/generations":
                        generations.append(request.url)

                page.on("request", count)
                page.goto(origin + "/index.html")
                space_id = page.evaluate("""async ({ endpoint, token }) => {
                    const { db, phoneImageLocal, phoneMediaLocal } = await import('/js/db.js');
                    const { createPhoneStorageAdapter } = await import('/js/phone/storage-adapter.js');
                    const { createPhoneContextAdapter } = await import('/js/phone/context-adapter.js');
                    const storage = createPhoneStorageAdapter({ context: createPhoneContextAdapter() });
                    await db.put('stories', { id: 'local-proof', title: '本地回归', protagonist: { name: '我' }, cards: [] });
                    await phoneMediaLocal.put({ url: endpoint, token });
                    await phoneImageLocal.put({ provider: 'siliconflow', baseUrl: endpoint, model: 'Kwai-Kolors/Kolors', apiKey: 'fixture' });
                    const spaceId = await storage.warmSpace({ hostStoryId: 'local-proof' });
                    const { phoneIdentityId: author } = await storage.readSpace(spaceId);
                    for (const [id, title, descriptions] of [
                        ['gallery', '两张图的笔记', ['第一张未生成', '生成第二张作为封面']],
                        ['detached', '离页完成', ['后台图片']],
                        ['transfer', '转存失败测试', ['转存错误']],
                        ['quota', '本机写入失败测试', ['存档错误']],
                    ]) {
                        await storage.put('post', { schemaVersion: 1, id, spaceId, author, platform: 'rednote', title,
                            text: '真实持久化测试', createdAt: Date.now(), tags: [], gallery: descriptions.map(description =>
                                ({ type: 'image', description, generationStatus: 'idle' })) });
                    }
                    storage.dispose();
                    location.hash = '#/phone/local-proof';
                    return spaceId;
                }""", {"endpoint": endpoint, "token": TOKEN})

                def tap(name, scope=page):
                    scope.get_by_role("button", name=name, exact=True).tap()

                def read_post(post_id):
                    return page.evaluate("""async ([spaceId, id]) => {
                        const { createPhoneStorageAdapter } = await import('/js/phone/storage-adapter.js');
                        const storage = createPhoneStorageAdapter({});
                        try { return await storage.read('post', spaceId, id); } finally { storage.dispose(); }
                    }""", [space_id, post_id])

                tap("小红书")
                tap("查看笔记 两张图的笔记")
                tap("第 2 张图")
                second = page.locator(".rn-slide").nth(1)
                page.evaluate("""() => {
                    const send = window.fetch.bind(window);
                    const gate = Promise.withResolvers();
                    window.releaseGeneration = gate.resolve;
                    window.fetch = async (url, init) => {
                        if (String(url).endsWith('/images/generations')) {
                            window.running = init.signal;
                            await gate.promise;
                        }
                        return send(url, init);
                    };
                }""")
                tap("生成", second)
                page.wait_for_function("!!window.running")
                page.evaluate("location.hash = '#/'")
                page.locator(".moyu-phone-root").wait_for(state="detached")
                page.evaluate("location.hash = '#/phone/local-proof'")
                tap("小红书")
                tap("查看笔记 两张图的笔记")
                tap("第 2 张图")
                expect(second).to_contain_text("正在生成")
                expect(second.get_by_role("button", name="取消")).to_be_visible()
                assert page.evaluate("!window.running.aborted")
                page.evaluate("window.releaseGeneration()")
                image = second.locator("img")
                expect(image).to_have_attribute("src", re.compile("^blob:"))
                image.evaluate("(img) => img.decode()")
                first_url = image.get_attribute("src")
                row = read_post("gallery")
                asset_id = row["gallery"][1]["assetId"]
                assert row["gallery"][0]["assetId"] is None and row["gallery"][1]["generationStatus"] == "ready"
                assert any(path.name.startswith(asset_id) for path in media_dir.iterdir()), "media asset missing on disk"
                assert reads == [asset_id] and len(generations) == 1

                page.evaluate("""() => {
                    const panel = document.querySelector('.phone-social-content');
                    window.renders = [];
                    new MutationObserver(() => {
                        const type = panel.dataset.socialPage;
                        const frame = panel.querySelector(type === 'feed'
                            ? '[data-post-id="gallery"] .rn-card-photo'
                            : '.rn-slide:nth-child(2) .moment-img-placeholder');
                        window.renders.push({ type, src: frame?.querySelector('img')?.src, text: frame?.textContent });
                    }).observe(panel, { childList: true });
                }""")
                tap("小红书返回")
                expect(page.locator(".rn-slide")).to_have_count(0)
                cover = page.get_by_role("button", name="查看笔记 两张图的笔记").locator(".rn-card-photo")
                expect(cover.locator("img")).to_have_attribute("src", first_url)
                expect(cover).to_have_text("")
                tap("查看笔记 两张图的笔记")
                expect(page.locator(".rn-slide").nth(1).locator("img")).to_have_attribute("src", first_url)
                assert page.evaluate("window.renders") == [
                    {"type": "feed", "src": first_url, "text": ""},
                    {"type": "post", "src": first_url, "text": ""},
                ]
                assert reads == [asset_id] and len(generations) == 1, "navigation fetched or generated again"
                print("通过：真实媒体写盘、第二张成为封面、详情卸载重挂首帧同步命中、重复 GET 为 0", flush=True)

                page.evaluate("""async ({ endpoint, token }) => {
                    const { phoneMediaLocal } = await import('/js/db.js');
                    await phoneMediaLocal.put({ url: endpoint, token });
                }""", {"endpoint": endpoint, "token": "wrong".ljust(40, "x")})
                tap("小红书返回")
                tap("查看笔记 转存失败测试")
                tap("生成", page.locator(".rn-slide"))
                expect(page.locator(".phone-social-feedback[data-error=true]")).to_contain_text("HTTP 401：媒体口令不正确")
                expect(page.locator(".rn-slide img")).to_have_count(0)
                expect(page.get_by_role("button", name="重试", exact=True)).to_be_visible()
                assert read_post("transfer")["gallery"][0]["assetId"] is None

                page.evaluate("""async ({ endpoint, token }) => {
                    const { phoneMediaLocal } = await import('/js/db.js');
                    await phoneMediaLocal.put({ url: endpoint, token });
                    const put = IDBObjectStore.prototype.put;
                    IDBObjectStore.prototype.put = function (value, ...args) {
                        if (this.name === 'kv' && value?.id === 'quota' && value.gallery?.[0]?.assetId)
                            throw new DOMException('Fixture quota', 'QuotaExceededError');
                        return put.call(this, value, ...args);
                    };
                }""", {"endpoint": endpoint, "token": TOKEN})
                tap("小红书返回")
                tap("查看笔记 本机写入失败测试")
                with page.expect_response(lambda res: res.request.method == "DELETE" and "/media/assets/" in res.url) as cleanup:
                    tap("生成", page.locator(".rn-slide"))
                assert cleanup.value.ok
                expect(page.locator(".phone-social-feedback[data-error=true]")).to_contain_text("本机存储空间不足")
                expect(page.locator(".rn-slide img")).to_have_count(0)
                expect(page.get_by_role("button", name="重试", exact=True)).to_be_visible()
                slot = read_post("quota")["gallery"][0]
                assert slot["assetId"] is None and slot["generationError"] == "image_save_failed"
                assert all(path.name.startswith(asset_id) for path in media_dir.iterdir())
                print("通过：媒体 401 和 IndexedDB 写入失败均显示顶部原因，回滚槽位并清理已转存文件", flush=True)
                page.evaluate("""async ({ endpoint, token }) => {
                    const send = window.fetch.bind(window);
                    const gate = Promise.withResolvers();
                    window.completeDetached = gate.resolve;
                    window.fetch = async (url, init) => {
                        if (String(url).endsWith('/images/generations')) {
                            window.detachedSignal = init.signal;
                            await gate.promise;
                        }
                        return send(url, init);
                    };
                }""", {"endpoint": endpoint, "token": TOKEN})
                tap("小红书返回")
                tap("查看笔记 离页完成")
                tap("生成", page.locator(".rn-slide"))
                page.wait_for_function("!!window.detachedSignal")
                page.evaluate("location.hash = '#/'")
                page.locator(".moyu-phone-root").wait_for(state="detached")
                assert page.evaluate("!window.detachedSignal.aborted")
                page.evaluate("window.completeDetached()")
                page.wait_for_function("""async spaceId => {
                    const { createPhoneStorageAdapter } = await import('/js/phone/storage-adapter.js');
                    const storage = createPhoneStorageAdapter({});
                    try { return !!(await storage.read('post', spaceId, 'detached')).gallery[0].assetId; }
                    finally { storage.dispose(); }
                }""", arg=space_id)
                page.evaluate("location.hash = '#/phone/local-proof'")
                tap("小红书")
                expect(page.locator('[data-post-id="detached"] .rn-card-photo img')).to_be_visible()
                tap("查看笔记 离页完成")
                expect(page.locator(".rn-slide img")).to_be_visible()
                print("通过：生图离页完成后重进列表与详情显示已落盘图片")
                browser.close()
        finally:
            server.terminate()
            site.shutdown()
