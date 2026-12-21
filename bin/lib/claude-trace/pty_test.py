"""Exercise a real local PTY with a fake CLI, without provider calls or credentials."""
import importlib.util
import json
import os
import pty
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('interactive_pty',
    Path(__file__).with_name('interactive-pty.py'))
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)


class PtyTests(unittest.TestCase):
    def fake(self, root, body):
        cli = root / 'fake-cli'
        cli.write_text('#!' + sys.executable + '\n' + body)
        cli.chmod(0o700)
        return str(cli)

    def test_native_terminal_stop_hook_and_environment(self):
        with tempfile.TemporaryDirectory(prefix="trace space '") as tmp:
            root = Path(tmp)
            cli = self.fake(root, '''import json, os, subprocess, sys, time
assert all(os.isatty(fd) for fd in (0, 1, 2))
assert 'CLAUDE_CODE_ENTRYPOINT' not in os.environ
assert 'CLAUDECODE' not in os.environ
assert '-p' not in sys.argv and '--print' not in sys.argv
settings = json.load(open(sys.argv[sys.argv.index('--settings') + 1]))
hook = settings['hooks']['Stop'][0]['hooks'][0]['command']
subprocess.run(hook, shell=True, input='{}', text=True, check=True)
print('private assistant text', flush=True)
time.sleep(20)
''')
            with patch.dict(os.environ, {'CLAUDE_TRACE_DIR': tmp,
                    'CLAUDE_CODE_ENTRYPOINT': 'sdk-ts', 'CLAUDECODE': '1',
                    'CLAUDE_TRACE_PRIVATE': '0'}):
                self.assertEqual(driver.run([cli, 'synthetic prompt'], root, timeout=5), 0)
            result = json.loads((root / 'pty-result.json').read_text())
            self.assertEqual(result['completion'], 'stop-hook')
            self.assertFalse((root / 'private-terminal.log').exists())
            self.assertEqual((root / 'pty-settings.json').stat().st_mode & 0o777, 0o600)

    def test_scripted_prompt_is_written_as_keys_with_enter(self):
        self.assertEqual(list(driver.prompt_keys('éx')), ['é'.encode(), b'x', b'\r'])

    def test_cursor_probes_are_answered_once_even_across_reads(self):
        wire = b'hello\x1b[6n\x1b[31mred\x1b[6n!'
        for cut in range(len(wire) + 1):
            first, count, pending = driver.terminal_chunk(wire[:cut])
            second, more, pending = driver.terminal_chunk(pending + wire[cut:])
            self.assertEqual(first + second, b'hello\x1b[31mred!')
            self.assertEqual(count + more, 2)
            self.assertEqual(pending, b'')

    def test_hotkey_submits_prompt_to_interactive_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = self.fake(root, """import json, subprocess, sys
assert 'keyboard trace' not in sys.argv
assert input() == 'keyboard trace'
assert input() == 'later'
settings = json.load(open(sys.argv[sys.argv.index('--settings') + 1]))
hook = settings['hooks']['Stop'][0]['hooks'][0]['command']
subprocess.run(hook, shell=True, input='{}', text=True, check=True)
""")
            master, keyboard = pty.openpty()
            try:
                env = {**os.environ, 'CLAUDE_TRACE_DIR': tmp, 'CLAUDE_TRACE_PRIVATE': '0'}
                env['CLAUDE_TRACE_KEY_DELAY_MS'] = '25'
                code = """import runpy, sys, os, time
write = os.write
ticks = []
def record(fd, data):
    if data:
        ticks.append(time.monotonic())
        if data == b'\\r':
            assert len(ticks) == len('keyboard trace') + 1
            assert all(b-a >= 0.024 for a,b in zip(ticks, ticks[1:]))
    return write(fd, data)
os.write = record
from pathlib import Path
driver = runpy.run_path(sys.argv[1])
sys.exit(driver['run']([sys.argv[2]], Path(sys.argv[3]), timeout=3,
                       prompt='keyboard trace', keyboard=int(sys.argv[4])))
"""
                with subprocess.Popen([sys.executable, '-c', code, spec.origin, cli, tmp,
                                       str(keyboard)], pass_fds=(keyboard,), env=env,
                                      stdin=subprocess.DEVNULL, stderr=subprocess.PIPE) as runner:
                    self.assertIn(b'Claude PID ', runner.stderr.readline())
                    os.write(master, b'\x1d')
                    time.sleep(0.1)
                    os.write(master, b'\x1b[12;34Rlater\r')
                    self.assertEqual(runner.communicate(timeout=6)[1], b'')
                    self.assertEqual(runner.returncode, 0)
            finally:
                os.close(master)
                os.close(keyboard)

    def test_timeout_is_failure_and_reaps_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = self.fake(root, 'import time\ntime.sleep(20)\n')
            with patch.dict(os.environ, {'CLAUDE_TRACE_DIR': tmp, 'CLAUDE_TRACE_PRIVATE': '0'}):
                self.assertEqual(driver.run([cli], root, timeout=0.2), 1)
            self.assertEqual(json.loads((root / 'pty-result.json').read_text())['completion'], 'timeout')


if __name__ == '__main__':
    unittest.main()
