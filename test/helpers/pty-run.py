# 疑似端末の中でコマンドを動かし、決まった問いが出るたびに、次の1行を打ち込むテスト用の補助。
#   python3 pty-run.py <問いの文字列> <打ち込む行の JSON 配列> <コマンド> [引数...]
# 打ち込む行が尽きたあとに問いが出たら、Ctrl-D を送る。コマンドの出力をそのまま出し、同じ終了コードで終わる。
import json
import os
import pty
import sys

prompt = sys.argv[1].encode()
lines = json.loads(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[3], sys.argv[3:])

seen = b''
asked = 0
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
    seen += chunk
    while seen.count(prompt) > asked:
        os.write(fd, (lines[asked] + '\n').encode() if asked < len(lines) else b'\x04')
        asked += 1
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
