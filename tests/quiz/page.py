"""Visit the real model detail in Vite, forwarding channel-probe API calls to the test router."""
import os
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

output = Path(os.environ['QUIZ_BROWSER_EVIDENCE'])
gateway = os.environ['QUIZ_GATEWAY']
token = os.environ['QUIZ_TOKEN']
priced = 'QUIZ_WITH_PRICES' in os.environ
requests = []


def respond(route):
    url = urlsplit(route.request.url)
    if url.hostname != '127.0.0.1':
        return route.abort()
    if not url.path.startswith('/api/'):
        return route.continue_()
    if '/channel-probe/' in url.path:
        requests.append((route.request.method, url.path))
        upstream = route.fetch(url=gateway + url.path + ('?' + url.query if url.query else ''),
                               headers={**route.request.headers, 'authorization': 'Bearer ' + token,
                                        'x-client-device-id': 'quiz-local'})
        assert upstream.ok, (url.path, upstream.status, upstream.text()[:200])
        return route.fulfill(response=upstream)
    if url.path == '/api/auth/refresh':
        return route.fulfill(json={'access_token': token})
    if url.path == '/api/users/me':
        return route.fulfill(json={'id':'local','username':'local','role':'admin'})
    return route.fulfill(json={})


with sync_playwright() as browser_tools:
    browser = browser_tools.chromium.launch(channel='chrome', headless=True)
    page = browser.new_page(locale='zh-CN', viewport={'width':1440,'height':1000})
    page.route('**/*', respond)
    page.goto('http://127.0.0.1:43138/admin/channel-probe')
    page.locator('.ch-summary').click()
    page.locator('.model-summary').click()
    page.get_by_role('button',name='开启题库检验').click()
    page.get_by_label('题库',exact=True).select_option('standard')
    page.get_by_label('频率',exact=True).select_option('day')
    review = page.get_by_role('button',name='核对计划与费用')
    review.click()
    page.get_by_text('每轮 23 请求',exact=False).wait_for()
    if not priced:
        page.get_by_text('缺少模型价格',exact=False).wait_for()
    suffix = '已定价' if priced else '缺价格'
    page.screenshot(path=str(output / ('模型详情-费用-' + suffix + '.png')),full_page=True)
    page.get_by_role('button',name='取消',exact=True).click()
    assert not any(method=='PUT' or path.endswith('/run') for method,path in requests)
    review.click()
    page.get_by_role('button',name='确认启用排程').click()
    page.get_by_role('button',name='关闭题库检验').wait_for()
    page.get_by_text('题库版本与历史',exact=True).click()
    page.locator('.quiz summary').filter(has_text='标准 23 题').click()
    page.get_by_text('正确 6，答错 6',exact=False).wait_for()
    page.screenshot(path=str(output / '模型详情-标准档历史.png'),full_page=True)
    page.get_by_role('button',name='关闭题库检验').click()
    page.get_by_role('button',name='开启题库检验').wait_for()
    assert sum(method=='PUT' for method,path in requests)==2
    assert not any(path.endswith('/run') for method,path in requests)
    print('browser PASS real overview, model detail, quote, cancel, enable, history, disable; generation requests=0', flush=True)
    browser.close()
