import gzip
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

# Hooks operate on HTTPFlow attributes only. No network, provider, or optional mitm installation.
sys.dont_write_bytecode = True
sys.modules['mitmproxy'] = types.SimpleNamespace(http=types.SimpleNamespace(HTTPFlow=object))
sys.modules['mitmproxy.net'] = types.SimpleNamespace(encoding=types.SimpleNamespace(
    decode=lambda data, kind: gzip.decompress(data) if kind == 'gzip' else data))


class CaptureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ['CLAUDE_TRACE_DIR'] = self.tmp.name
        os.environ.pop('CLAUDE_TRACE_PRIVATE', None)
        spec = importlib.util.spec_from_file_location('capture', Path(__file__).with_name('capture.py'))
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)

    def tearDown(self):
        self.tmp.cleanup()

    def flow(self):
        body = {'model': 'claude-opus-5-5', 'max_tokens': 64,
            'system': [{'type': 'text', 'text': 'x-anthropic-billing-header: cc_version=2.1.301.123; cc_entrypoint=cli; cch=12345; cc_prompt_id=private-prompt; cc_turn_origin=human;'}],
            'messages': [{'role': 'user', 'content': 'private-prompt-text'}],
            'metadata': {'user_id': json.dumps({'device_id': 'private-device',
                'account_uuid': 'private-account', 'session_id': 'private-session'})}}
        request = types.SimpleNamespace(host='api.anthropic.com', method='POST',
            path='/v1/messages?beta=true', query={'beta': 'true'}, http_version='HTTP/1.1',
            headers={'Authorization': 'Bearer private-secret', 'User-Agent': 'claude-cli/test',
                'X-Claude-Code-Session-Id': 'private-session', 'X-Unknown': 'private-secret',
                'X-Claude-Code-Sandy-Plover': '[{"name":"Agent"}]'},
            content=json.dumps(body).encode())
        return types.SimpleNamespace(request=request, metadata={},
            response=types.SimpleNamespace(status_code=200, http_version='HTTP/2',
                headers={'content-type': 'text/event-stream', 'set-cookie': 'private-secret',
                    'anthropic-ratelimit-unified-status': 'allowed'}))

    def test_stream_and_secrets(self):
        flow = self.flow()
        self.module.request(flow)
        self.module.responseheaders(flow)
        chunks = [b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"cache_read_input_tokens":123}}}\n\n',
            b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"private-reply"}}\n\n',
            b'event: message_stop\ndata: {"type":"message_stop"}\n\n']
        for chunk in chunks:
            self.assertEqual(flow.response.stream(chunk), chunk)
        self.module.response(flow)
        path = Path(self.tmp.name) / 'flows.jsonl'
        text = path.read_text()
        for secret in ['private-secret', 'private-prompt-text', 'private-reply',
                       'private-device', 'private-account', 'private-session', 'private-prompt']:
            self.assertNotIn(secret, text)
        record = json.loads(text)
        self.assertTrue(record['beta_query'])
        self.assertEqual(record['chunks'], 3)
        self.assertEqual(record['headers']['x-claude-code-session-id'],
            record['body']['metadata']['user_id']['session_id'])
        self.assertEqual(record['headers']['x-claude-code-sandy-plover'], '[{"name":"Agent"}]')
        self.assertEqual(record['events'][0]['message']['usage']['cache_read_input_tokens'], 123)
        self.assertNotIn('set-cookie', record['response_headers'])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertFalse((Path(self.tmp.name) / 'private-bodies.jsonl').exists())

    def test_tool_input_keeps_names_but_no_values(self):
        flow = self.flow()
        flow.request.content = json.dumps({'model': 'claude-opus-5-5', 'max_tokens': 64, 'tools': [
            {'name': 'x', 'input_schema': {'properties': {'type': {'type': ['string', 'null']}}}}], 'messages': [
            {'role': 'assistant', 'content': [{'type': kind, 'id': 'private-id', 'name': 'x', 'input': {
                'command': 'private-command', 'scope': 'private-scope', 'model': ['private-model'],
                'todos': [{'status': 'private-status', 'pin': 90210417, 'done': True, 'note': None}]}}]}
            for kind in ('tool_use', 'server_tool_use', 'mcp_tool_use')]}).encode()
        self.module.request(flow)
        body = flow.metadata['trace']['body']
        text = json.dumps(body)
        self.assertNotIn('private-', text)
        self.assertNotIn('90210417', text)
        self.assertEqual((body['model'], body['max_tokens']), ('claude-opus-5-5', 64))
        for message in body['messages']:
            self.assertEqual(message['content'][0]['input'], {'command': '<redacted: 15 chars>',
                'scope': '<redacted: 13 chars>', 'model': ['<redacted: 13 chars>'],
                'todos': [{'status': '<redacted: 14 chars>', 'pin': '<redacted>', 'done': '<redacted>',
                           'note': None}]})

    def test_request_class_retains_only_known_enums(self):
        flow = self.flow()
        flow.request.headers['x-claude-code-request-class'] = 'main'
        flow.request.headers['x-claude-1p-request-class'] = 'private-secret'
        flow.request.headers['x-cc-atis'] = 'private-secret'
        self.module.request(flow)
        headers = flow.metadata['trace']['headers']
        self.assertEqual(headers['x-claude-code-request-class'], 'main')
        self.assertEqual(headers['x-claude-1p-request-class'], '<redacted>')
        self.assertEqual(headers['x-cc-atis'], '<redacted>')

    def test_first_party_request_class_retains_foreground_agent_enum(self):
        flow = self.flow()
        flow.request.headers['x-claude-1p-request-class'] = 'blocking-subagent'
        self.module.request(flow)
        self.assertEqual(flow.metadata['trace']['headers']['x-claude-1p-request-class'],
                         'blocking-subagent')

    def test_gzip_stream_is_forwarded_compressed_but_analyzed_decoded(self):
        flow = self.flow()
        flow.response.headers['content-encoding'] = 'gzip'
        self.module.request(flow)
        self.module.responseheaders(flow)
        chunk = gzip.compress(b'data: {"type":"message_start","message":{"usage":{"cache_read_input_tokens":789}}}\n\n')
        self.assertEqual(flow.response.stream(chunk), chunk)
        self.module.response(flow)
        record = json.loads((Path(self.tmp.name) / 'flows.jsonl').read_text())
        self.assertEqual(record['events'][0]['message']['usage']['cache_read_input_tokens'], 789)

    def test_private_wire_requires_explicit_opt_in_and_excludes_auth_headers(self):
        self.module.PRIVATE = True
        flow = self.flow()
        self.module.request(flow)
        raw = (Path(self.tmp.name) / 'private-bodies.jsonl').read_text()
        self.assertNotIn('private-secret', raw)
        self.assertEqual((Path(self.tmp.name) / 'private-bodies.jsonl').stat().st_mode & 0o777, 0o600)

    def test_token_exchange_is_never_captured(self):
        flow = self.flow()
        flow.request.path = '/v1/oauth/token'
        flow.request.content = b'{"refresh_token":"private-secret"}'
        self.module.PRIVATE = True
        self.module.request(flow)
        self.assertEqual(flow.metadata, {})
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])

    def test_response_capture_is_bounded_but_forwarding_is_not(self):
        flow = self.flow()
        self.module.request(flow)
        self.module.responseheaders(flow)
        chunk = b'x' * (self.module.LIMIT + 5)
        self.assertEqual(flow.response.stream(chunk), chunk)
        self.assertEqual(len(flow.metadata['trace_bytes']), self.module.LIMIT)
        self.module.response(flow)
        record = json.loads((Path(self.tmp.name) / 'flows.jsonl').read_text())
        self.assertTrue(record['capture_truncated'])
        self.assertEqual(record['response_bytes'], len(chunk))


if __name__ == '__main__':
    unittest.main()
