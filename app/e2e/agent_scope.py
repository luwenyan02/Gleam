"""显式选择仅本次提问使用的范围。普通对话、重试和界面快捷操作不要调用。"""


def choose_scope(page, scope):
    page.locator('#sp-life-chat [data-chat-task]').click()
    page.locator(f'#sheet.open [data-agent-scope="{scope}"]').click()
    page.locator('#sheet.open').wait_for(state='hidden')


def answer_chat(route, text):
    """只模拟统一入口的普通回答，断言浏览器没有发起联网检索。"""
    request = route.request
    assert request.url.endswith('/chat/completions')
    data = request.post_data_json
    assert not data.get('enable_search') and not data.get('search_options')
    route.fulfill(json={'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': text}}]})
