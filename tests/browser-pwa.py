"""Exercise the real Service Worker update lifecycle in Chromium."""
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import which
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect


ROOT = Path(__file__).resolve().parents[1]
PREFIX = "/moyu"
OLD_VERSION = "0.6.16-personal.75-phone-v1.1.3"
VERSION = (ROOT / "js/util.js").read_text().split("export const APP_VERSION = '")[1].split("'")[0]
OLD_WORKER = f"""
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {{
    if (event.data?.type === 'moyu:pwa-version') {{
        event.ports[0].postMessage({{version: {json.dumps(OLD_VERSION)}}});
    }}
}});
"""


class Site(SimpleHTTPRequestHandler):
    def __init__(self, *args):
        super().__init__(*args, directory=str(ROOT))

    def log_message(self, *_):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if not self.path.startswith(PREFIX + "/"):
            self.send_error(404)
            return
        self.path = self.path[len(PREFIX):]
        path = urlsplit(self.path).path
        phase = self.server.phase
        if path == "/sw.js" and phase == "old":
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript")
            self.end_headers()
            self.wfile.write(OLD_WORKER.encode())
        elif (phase, path) in {
            ("script-fail", "/sw.js"), ("core-fail", "/css/app.css"), ("optional-fail", "/css/phone.css"),
        }:
            self.send_error(404)
        else:
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionResetError):
                # Chromium can abort the rest of the core fetches when one returns 404.
                pass


with ThreadingHTTPServer(("127.0.0.1", 0), Site) as site, sync_playwright() as playwright:
    threading.Thread(target=site.serve_forever, daemon=True).start()
    browser = playwright.chromium.launch(executable_path=which("chromium"))
    base = f"http://127.0.0.1:{site.server_port}{PREFIX}"
    read_status = "async () => (await import('./js/pwa-update.js')).readPwaStatus()"
    for phase in ("script-fail", "core-fail", "optional-fail"):
        site.phase = "old"
        with browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True) as context:
            page = context.new_page()
            page.goto(base + "/index.html#/settings")
            page.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'")
            assert page.evaluate(read_status)["version"] == OLD_VERSION
            button = page.get_by_role("button", name="检查更新并刷新")
            button.evaluate("(node) => { const section = node.closest('details'); if (section) section.open = true; }")
            expect(page.get_by_text("当前页面仍在使用旧缓存版本")).to_be_visible()
            page.evaluate("""async () => {
                const workers = navigator.serviceWorker;
                const old = workers.controller;
                const registration = await workers.getRegistration();
                addEventListener('pagehide', () => {
                    const current = workers.controller;
                    sessionStorage.setItem('reloaded-under-new-worker', String(
                        current !== old && current?.state === 'activated' && current === registration.active
                    ));
                }, { once: true });
            }""")
            site.phase = phase
            button.tap()
            if phase == "optional-fail":
                page.wait_for_url("**/index.html?refresh=*#/settings")
                page.wait_for_function("navigator.serviceWorker.controller?.state === 'activated'")
                assert page.evaluate(read_status)["version"] == VERSION
                assert page.evaluate("sessionStorage.getItem('reloaded-under-new-worker')") == "true"
                assert page.evaluate("""async () => {
                    const cache = await caches.open('moyu-yl2c-personal-' + (await import('./js/util.js')).APP_VERSION);
                    return !!(await cache.match('./js/main.js'));
                }""")
            else:
                expect(page.locator("#toast")).to_have_text("更新失败，当前版本仍可继续使用")
                assert "?refresh=" not in page.url
                status = page.evaluate(read_status)
                assert status["version"] == OLD_VERSION and status["controller"] == "activated"
                assert status["lastStage"] == "update-failed"
            print(f"通过：{phase}", flush=True)
    browser.close()
    site.shutdown()
