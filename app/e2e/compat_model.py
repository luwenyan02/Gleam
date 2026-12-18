"""模拟已检测为仅支持文本的端点，从真实请求读取动作字典和观察。"""
import hashlib
import json


def mode_key(base_url, model):
    identity = json.dumps([base_url, model], separators=(',', ':'), ensure_ascii=False).encode()
    return 'gleam.tool-mode.v2.' + hashlib.sha256(identity).hexdigest()


def use_compatible(ctx, base_url='https://dashscope.aliyuncs.com/compatible-mode/v1', model='qwen4-max'):
    ctx.add_init_script(f"sessionStorage.setItem('{mode_key(base_url, model)}', 'json')")


def dictionary(body):
    assert 'tools' not in body and 'tool_choice' not in body
    assert all(m['role'] != 'tool' and 'tool_calls' not in m for m in body['messages'])
    system = body['messages'][0]
    assert system['role'] == 'system'
    return next((json.loads(line) for line in system['content'].splitlines() if line.startswith('[{"代号":')), [])


def observations(body):
    values = []
    for message in body['messages']:
        if message['role'] == 'user' and message['content'].startswith('{"observation":'):
            values.append(json.loads(message['content'])['observation'])
    return values


def action(name, args):
    return {'content': json.dumps({'name': name, 'args': args}, ensure_ascii=False)}
