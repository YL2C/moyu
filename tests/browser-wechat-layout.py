"""WeChat mobile layout and interaction. Serve the repository at 127.0.0.1:8976."""

from shutil import which

from playwright.sync_api import expect, sync_playwright


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=which("chromium"))
    for width in (375, 390, 430):
        with browser.new_context(viewport={"width": width, "height": 844}, is_mobile=True, has_touch=True) as context:
            page = context.new_page()
            page.goto("http://127.0.0.1:8976/tests/browser-wechat.html")
            report = page.locator("#report")
            page.wait_for_function("/通过：|失败：/.test(document.querySelector('#report').textContent)", timeout=45000)
            expect(report).to_contain_text("项微信浏览器验收")
            expect(report).to_contain_text(f"单行输入栏贴底 {width}px")
            print(f"{width}px: {report.inner_text().splitlines()[0]}")
    browser.close()
