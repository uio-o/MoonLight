import os
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


base = 'http://127.0.0.1:43127'
channel = dict(id='channel', kind='channel', channel_id='fixture', channel_name='本机渠道', key_id='key', endpoint_id='endpoint', enabled=True, freq='week', interval_n=1, at_time='18:00', week_days='1', offset_minutes=0, probe_message='', cadence_text='每周一', history=[], last_status=None, next_due_in_seconds=1000)
model = dict(channel, id='model', kind='model', model_name='local-pelican')
target = dict(channel='fixture', model='local-pelican', key='key', endpoint='endpoint', config=None, enabled=True)
requests = []


def respond(route):
    url = urlsplit(route.request.url)
    if url.hostname != '127.0.0.1':
        return route.abort()
    path = url.path
    if not path.startswith('/api/'):
        return route.continue_()
    requests.append((route.request.method, path))
    payload = {}
    if path == '/api/auth/refresh':
        payload = {'access_token': 'local-browser-fixture'}
    elif path == '/api/users/me':
        payload = dict(id='local', username='local', role='admin')
    elif path.endswith('/channel-probe/overview'):
        payload = dict(generated_at_unix_secs=1000, targets=[channel,model], totals={'channel_total':1,'model_total':1}, notes=[])
    elif path.endswith('/pelican'):
        payload = target
    elif path.endswith('/pelican/quote'):
        payload = dict(target=target, config=route.request.post_data_json['config'], frequency='每周一 18:00', monthly_runs=4.348, unit_usd=None, monthly_usd=None, input_token_budget=300, output_token_budget=4096)
    elif path.endswith('/runs'):
        payload = {'runs':[dict(id='fixture-run',created_at_unix_secs=int(time.time()) - 7 * 86400 + 120,reason='覆盖 3/6，需看作品确认',detail_json={'preview':True,'has_artwork':True,'scores':[2,None,1,None,1,None]})]}
    elif path.endswith('/artwork'):
        payload = {'svg':(Path(__file__).parents[1]/'fixtures/pelican/rotation.svg').read_text()}
    route.fulfill(json=payload)


with sync_playwright() as browser_tools:
    browser = browser_tools.chromium.launch(channel=os.environ.get('PELICAN_BROWSER','chrome'), headless=True)
    page = browser.new_page(locale='zh-CN')
    page.clock.install()
    page.route('**/*', respond)
    page.goto(base + '/admin/channel-probe')
    page.locator('.ch-summary').click()
    page.locator('.model-summary').click()
    page.get_by_role('button',name='鹈鹕检验设置').click()
    page.get_by_role('button',name='核对排程与费用').click()
    page.get_by_text('单次 暂无法估算，每月 暂无法估算').wait_for()
    page.get_by_role('button',name='取消',exact=True).click()
    assert not any(method=='PUT' or path.endswith('/run') for method,path in requests)
    page.get_by_role('button',name='鹈鹕作品历史').click()
    page.get_by_role('button',name='查看作品').wait_for()
    assert not any(path.endswith('/artwork') for _,path in requests)
    page.get_by_role('button',name='查看作品').click()
    image=page.get_by_alt_text('本次鹈鹕骑自行车作品')
    image.wait_for()
    image.evaluate('(image) => image.decode()')
    assert image.evaluate('(image) => image.naturalWidth > 0 && image.src.startsWith("blob:")')
    page.screenshot(path='target/pelican-model-detail.png',full_page=True)
    preview_url = image.get_attribute('src')
    page.evaluate("""() => {
        const original = URL.revokeObjectURL.bind(URL);
        window.revokedPreviewUrls = [];
        URL.revokeObjectURL = url => {
            window.revokedPreviewUrls.push(url);
            original(url);
        };
    }""")
    page.clock.fast_forward(121_000)
    page.get_by_text('原作已到期清理').wait_for()
    image.wait_for(state='detached')
    page.get_by_text('覆盖 3/6，需看作品确认').wait_for()
    assert page.evaluate('(url) => window.revokedPreviewUrls.includes(url)', preview_url)
    print('Browser route, cancellation, lazy history, isolated image decoded and revoked at expiry. Probe requests:',[r for r in requests if '/channel-probe/' in r[1]])
    browser.close()
