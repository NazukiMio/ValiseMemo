# ValiseMemo / LongMemEval: serve thinkingmachines/Inkling-2-Mini from a Colab G4 (RTX PRO 6000, 96 GB).
#
# HOW TO USE: open a Colab notebook with a G4 GPU runtime, paste this whole file into ONE cell, run it.
# It prints a block of `LME_QWEN_*` lines. Copy them into ~/.config/valisememo/colab.env on the Mac (see README.md).
#
# NOTES
# * Tunnel: paste a Tailscale auth key at the prompt to join your tailnet (no 100 s cap, private); leave it empty to use a
#   Cloudflare quick tunnel instead. Make the key ephemeral + reusable in the Tailscale admin console; never share it.
# * The quick-tunnel URL (trycloudflare.com) CHANGES on every restart of this cell or of the tunnel.
#   After any restart, update LME_QWEN_BASE_URL in the env file. The API key changes too, on every run.
# * Headless (colab CLI, see ctl.sh): set TS_AUTHKEY=... for Tailscale or LME_TUNNEL=cloudflared to skip the prompt.
# * Re-running the cell is safe: it kills the old server and tunnel first.
# * The cell never returns; it prints a status line every few minutes so the runtime stays active.
#   Stop the cell (square button) to end the loop; the server keeps running in the background.
#   To stop the server and save compute units: Runtime > Disconnect and delete runtime.
# * Engine order: vLLM nightly (time-boxed) -> fallback llama.cpp (CUDA build) with ggml-org Q8_0 GGUF.
# * Set DRY_RUN=1 (env var) to test the logic offline: skips GPU, installs and the tunnel, and serves a stub.
import json, os, re, secrets, shutil, signal, subprocess, sys, threading, time, urllib.error, urllib.request

DRY_RUN = bool(os.environ.get('DRY_RUN'))
MODEL = 'thinkingmachines/Inkling-2-Mini'         # served model name (both engines)
GGUF_REPO, GGUF_FILE = 'ggml-org/Inkling-2-Mini-GGUF', 'Inkling-2-Mini-Q8_0.gguf'
PORT = int(os.environ.get('LME_PORT', '8000'))
WORK = os.environ.get('LME_WORK', '/content/lme')   # logs, venv, llama.cpp checkout, model files
VLLM_TIMEBOX_S = int(os.environ.get('LME_VLLM_TIMEBOX_S', '1500'))   # install + load + first answer
LLAMA_TIMEBOX_S = int(os.environ.get('LME_LLAMA_TIMEBOX_S', '1500'))  # per context attempt (load + first answer)
STATUS_EVERY_S = int(os.environ.get('LME_STATUS_EVERY_S', '240'))
MAX_LEN_VLLM = int(os.environ.get('LME_MAX_LEN', '65536'))
SLOTS = 16
USE_DSPARK = bool(os.environ.get('LME_DSPARK'))      # recipe's speculative decoding; off by default (unverified on sm_120)
KEY = secrets.token_urlsafe(24)
LOCAL = f'http://127.0.0.1:{PORT}'
os.makedirs(WORK, exist_ok=True)
TS_KEY = os.environ.get('TS_AUTHKEY', '')
if not TS_KEY and not DRY_RUN and os.environ.get('LME_TUNNEL') != 'cloudflared':                      # optional: Tailscale instead of the Cloudflare quick tunnel
    import getpass
    TS_KEY = getpass.getpass('Tailscale auth key (tskey-...; leave empty to use the Cloudflare quick tunnel): ').strip()


def say(msg):
    print(f'[{time.strftime("%H:%M:%S")}] {msg}', flush=True)


def sh(cmd, log=None, check=True, env=None, cwd=None):
    """Run a shell command to completion. Output goes to the log file, last lines are shown on failure."""
    f = open(log, 'ab') if log else subprocess.DEVNULL
    r = subprocess.run(cmd, shell=True, stdout=f, stderr=subprocess.STDOUT, env=env, cwd=cwd)
    if log:
        f.close()
    if check and r.returncode != 0:
        tail = tail_of(log) if log else ''
        raise RuntimeError(f'command failed ({r.returncode}): {cmd.split()[0]} ...\n{tail}')
    return r.returncode


def tail_of(path, n=15):
    try:
        with open(path, 'rb') as f:
            return b''.join(f.readlines()[-n:]).decode('utf8', 'replace')
    except OSError:
        return ''


def spawn(argv, log, env=None, cwd=None):
    """Start a background process in its own session (so the whole group can be killed)."""
    f = open(log, 'ab')
    return subprocess.Popen(argv, stdout=f, stderr=subprocess.STDOUT, env=env, cwd=cwd, start_new_session=True)


def kill_old():
    for pat in ('vllm serve', 'llama-server', 'cloudflared tunnel', 'lme_stub_server'):
        subprocess.run(['pkill', '-f', pat], stderr=subprocess.DEVNULL)
    for _ in range(30):                              # wait until the port is free
        try:
            urllib.request.urlopen(LOCAL + '/health', timeout=1)
            time.sleep(1)
        except Exception:
            return
    say('warning: something still answers on the port after 30 s')


def stop(proc):
    if proc and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(10)
        except Exception:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except Exception:
                pass


def http(method, url, body=None, key=None, timeout=60):
    h = {'content-type': 'application/json'}
    if key:
        h['authorization'] = f'Bearer {key}'
    req = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers=h, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read().decode('utf8', 'replace')


def gpu_info():
    if DRY_RUN:
        return {'name': 'DRY-RUN (no GPU)', 'mem_mb': 0, 'cap': '12.0'}
    out = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total,compute_cap,driver_version', '--format=csv,noheader,nounits'],
                         capture_output=True, text=True)
    if out.returncode != 0 or not out.stdout.strip():
        raise SystemExit('No GPU found (nvidia-smi failed). Runtime > Change runtime type > pick the G4 GPU, then rerun.')
    name, mem, cap, drv = [x.strip() for x in out.stdout.strip().splitlines()[0].split(',')]
    say(f'GPU: {name}, {mem} MiB, compute capability {cap}, driver {drv}')
    if int(mem) < 60000:
        say('warning: less than 60 GB of GPU memory; Q8_0 plus 16 slots may not fit. The G4 has 96 GB.')
    return {'name': name, 'mem_mb': int(mem), 'cap': cap}


def chat_probe(base, key, timeout=300, extra=None):
    body = {'model': MODEL, 'messages': [{'role': 'user', 'content': 'Answer with one short sentence: what is 17 times 3?'}],
            'max_tokens': 400, 'temperature': 0}
    body.update(extra or {})
    t0 = time.time()
    status, text = http('POST', base + '/v1/chat/completions', body, key, timeout)
    j = json.loads(text)
    m = j['choices'][0]['message']
    out = (m.get('content') or '')
    if not out.strip() and not (m.get('reasoning_content') or m.get('reasoning')):
        raise RuntimeError('empty reply')
    return {'secs': round(time.time() - t0, 1), 'usage': j.get('usage'), 'reply': out.strip()[:100]}


def wait_ready(proc, log, timebox_s):
    """Wait for /health, then a real chat call. Returns True on success, False on failure/timeout."""
    t0 = time.time()
    while time.time() - t0 < timebox_s:
        if proc.poll() is not None:
            say(f'server exited with code {proc.returncode}. Log tail:\n{tail_of(log)}')
            return False
        try:
            if http('GET', LOCAL + '/health', timeout=3)[0] == 200:
                break
        except Exception:
            pass
        time.sleep(5)
    else:
        say(f'health not reached within {timebox_s} s. Log tail:\n{tail_of(log)}')
        return False
    say('server healthy, sending one test call ...')
    try:
        r = chat_probe(LOCAL, KEY, timeout=max(60, timebox_s - int(time.time() - t0)))
        say(f'test call ok: {r["secs"]} s, usage={r["usage"]}, reply={r["reply"]!r}')
        return True
    except Exception as e:
        say(f'test call failed: {e}\nLog tail:\n{tail_of(log)}')
        return False


# ---------------------------------------------------------------- engines
def start_vllm(gpu):
    venv = f'{WORK}/vllm-env'
    log = f'{WORK}/vllm.log'
    say(f'vLLM: installing nightly into an isolated venv ({venv}); log: {log}')
    sh('pip install -q uv', log)
    py = f'{sys.version_info.major}.{sys.version_info.minor}'
    sh(f'uv venv {venv} --python {py}', log)
    sh(f'uv pip install --python {venv}/bin/python -U vllm --pre --extra-index-url https://wheels.vllm.ai/nightly '
       f'--index-strategy unsafe-best-match', log)
    ver = subprocess.run([f'{venv}/bin/python', '-c', 'import vllm;print(vllm.__version__)'], capture_output=True, text=True).stdout.strip()
    say(f'vLLM version: {ver or "unknown"}')
    argv = [f'{venv}/bin/vllm', 'serve', MODEL, '--host', '127.0.0.1', '--port', str(PORT), '--tensor-parallel-size', '1',
            '--served-model-name', MODEL, '--reasoning-parser', 'inkling', '--max-model-len', str(MAX_LEN_VLLM),
            '--max-num-seqs', '32', '--gpu-memory-utilization', '0.90']
    if USE_DSPARK:
        argv += ['--speculative-config', '{"method":"dspark","num_speculative_tokens":7,"draft_sample_method":"probabilistic"}']
    env = dict(os.environ, VLLM_API_KEY=KEY, PATH=f'{venv}/bin:' + os.environ['PATH'])
    return spawn(argv, log, env=env), f'vllm {ver}', log


def start_llamacpp(gpu):
    log = f'{WORK}/llama.log'
    src = f'{WORK}/llama.cpp'
    say(f'llama.cpp: building with CUDA (about 10 min); log: {log}')
    if not os.path.isdir(src):
        sh(f'git clone --depth 1 https://github.com/ggml-org/llama.cpp {src}', log)
    arch = gpu['cap'].replace('.', '')
    sh(f'cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES={arch} -DCMAKE_BUILD_TYPE=Release', log, cwd=src)
    sh(f'cmake --build build --target llama-server -j {os.cpu_count() or 4}', log, cwd=src)
    commit = subprocess.run(['git', 'rev-parse', '--short', 'HEAD'], capture_output=True, text=True, cwd=src).stdout.strip()
    say(f'downloading {GGUF_REPO}/{GGUF_FILE} (27.8 GB) ...')
    sh('pip install -q huggingface_hub', log)
    from huggingface_hub import hf_hub_download
    path = hf_hub_download(GGUF_REPO, GGUF_FILE, local_dir=f'{WORK}/gguf')
    return src, path, f'llama.cpp {commit}'


def run_llamacpp(src, path, engine):
    log = f'{WORK}/llama.log'
    for per_slot in (32768, 16384, 8192):            # shrink the context if the load runs out of memory
        say(f'llama-server: {SLOTS} slots x {per_slot} ctx')
        argv = [f'{src}/build/bin/llama-server', '-m', path, '--host', '127.0.0.1', '--port', str(PORT), '-a', MODEL,
                '-c', str(SLOTS * per_slot), '-np', str(SLOTS), '-ngl', '99', '--jinja', '--api-key', KEY]
        proc = spawn(argv, log)
        if wait_ready(proc, log, LLAMA_TIMEBOX_S):
            return proc, f'{engine}, Q8_0, {SLOTS}x{per_slot}'
        stop(proc)
    return None, None


# ---------------------------------------------------------------- stub (dry run only)
STUB = r'''
# lme_stub_server
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
KEY, PORT = sys.argv[1], int(sys.argv[2])
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        if self.path == '/health': return self._send(200, {'status': 'ok'})
        if self.headers.get('authorization') != 'Bearer ' + KEY: return self._send(401, {'error': 'unauthorized'})
        self._send(200, {'data': [{'id': 'stub'}]})
    def do_POST(self):
        if self.headers.get('authorization') != 'Bearer ' + KEY: return self._send(401, {'error': 'unauthorized'})
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        eff = (body.get('chat_template_kwargs') or {}).get('reasoning_effort', 0.9)
        think = 0 if eff in (0, 0.0, 'none') else 200
        self._send(200, {'choices': [{'message': {'content': '51', 'reasoning_content': 'x ' * think if think else None}}],
                         'usage': {'prompt_tokens': 20, 'completion_tokens': 3 + think, 'total_tokens': 23 + think}})
ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
'''


def start_stub():
    path = f'{WORK}/lme_stub_server.py'
    open(path, 'w').write(STUB)
    return spawn([sys.executable, path, KEY, str(PORT)], f'{WORK}/stub.log')


# ---------------------------------------------------------------- tunnel
TUNNEL_RE = re.compile(r'https://[a-z0-9-]+\.trycloudflare\.com')


def find_tunnel_url(text):
    m = TUNNEL_RE.search(text)
    return m.group(0) if m else None


def start_tunnel():
    exe = f'{WORK}/cloudflared'
    if not os.path.exists(exe):
        say('downloading cloudflared ...')
        urllib.request.urlretrieve('https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64', exe)
        os.chmod(exe, 0o755)
    log = f'{WORK}/tunnel.log'
    open(log, 'wb').close()
    proc = spawn([exe, 'tunnel', '--url', LOCAL, '--no-autoupdate'], log)
    t0 = time.time()
    while time.time() - t0 < 90:
        url = find_tunnel_url(tail_of(log, 200))
        if url:
            for _ in range(24):                      # DNS for a fresh tunnel can take a moment
                try:
                    http('GET', url + '/v1/models', key=KEY, timeout=10)
                    return proc, url
                except urllib.error.HTTPError as e:
                    if e.code in (401, 403, 404):
                        return proc, url
                except Exception:
                    pass
                time.sleep(5)
            say('tunnel URL found but not reachable yet; printing it anyway')
            return proc, url
        if proc.poll() is not None:
            break
        time.sleep(2)
    raise RuntimeError('cloudflared gave no URL:\n' + tail_of(log))


TS_SOCK = '/tmp/tailscaled.sock'


def start_tailscale(authkey):
    """Join the user's tailnet with a userspace-networking tailscaled (Colab has no /dev/net/tun). Returns (proc, url)."""
    log = f'{WORK}/tailscale.log'
    if not shutil.which('tailscaled'):
        say('installing tailscale ...')
        sh('curl -fsSL https://tailscale.com/install.sh | sh', log)
    proc = spawn(['tailscaled', '--tun=userspace-networking', f'--socket={TS_SOCK}', '--state=mem:'], log)
    time.sleep(3)
    r = subprocess.run(['tailscale', f'--socket={TS_SOCK}', 'up', f'--auth-key={authkey}', '--hostname=colab-inkling'],
                       capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise RuntimeError('tailscale up failed: ' + r.stderr.replace(authkey, '<key>')[-300:])
    ip = subprocess.run(['tailscale', f'--socket={TS_SOCK}', 'ip', '-4'], capture_output=True, text=True).stdout.strip()
    if not ip:
        raise RuntimeError('tailscale has no IPv4 address')
    return proc, f'http://{ip}:{PORT}'


def print_env(url, engine):
    print('\n' + '=' * 70)
    print(f'ENGINE: {engine}')
    print('Copy these lines into ~/.config/valisememo/colab.env (chmod 600). The URL and key change on every restart.')
    print(f'LME_QWEN_BASE_URL={url}/v1')
    print(f'LME_QWEN_API_KEY={KEY}')
    print(f'LME_QWEN_MODEL={MODEL}')
    print(f'LME_QWEN_MODEL_MAIN={MODEL}')
    if 'trycloudflare' in url:
        print('Note: Cloudflare cuts a non-streaming request after ~100 s with a 524; keep per-call thinking short.')
    else:
        print('Tailscale: the Mac must be logged in to the same tailnet. No 100 s cap. Plain http inside the WireGuard tunnel.')
    print('=' * 70 + '\n', flush=True)


def gpu_line():
    if DRY_RUN:
        return 'gpu=n/a'
    r = subprocess.run(['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader'], capture_output=True, text=True)
    return 'gpu=' + r.stdout.strip().replace('\n', ' | ')


def keep_alive(server, tunnel, url, engine, iterations=None):
    n = 0
    while iterations is None or n < iterations:
        n += 1
        time.sleep(STATUS_EVERY_S)
        alive = server.poll() is None
        t_alive = DRY_RUN or tunnel.poll() is None
        say(f'status: engine {"up" if alive else "DOWN"}, tunnel {"up" if t_alive else "DOWN"}, {gpu_line()}')
        if not alive:
            say('the server died. Log tail:\n' + tail_of(f'{WORK}/vllm.log' if engine.startswith('vllm') else f'{WORK}/llama.log') + '\nRerun the cell.')
            return
        if not t_alive:
            say('tunnel died, starting a new one (the URL may change!)')
            tunnel, url = start_tailscale(TS_KEY) if TS_KEY else start_tunnel()
            print_env(url, engine)


def main():
    say(f'dry run: {DRY_RUN}')
    gpu = gpu_info()
    say('stopping any old server / tunnel ...')
    kill_old()
    server = engine = None
    if DRY_RUN:
        server, engine = start_stub(), 'stub (dry run)'
        if not wait_ready(server, f'{WORK}/stub.log', 30):
            raise SystemExit('stub failed')
        url = LOCAL
        print_env(url, engine)
        keep_alive(server, None, url, engine, iterations=1)
        return
    try:
        proc, engine, log = start_vllm(gpu)
        if wait_ready(proc, log, VLLM_TIMEBOX_S):
            server = proc
        else:
            stop(proc)
    except Exception as e:
        say(f'vLLM route failed: {e}')
        kill_old()
    if server is None:
        say('falling back to llama.cpp')
        src, path, eng = start_llamacpp(gpu)
        server, engine = run_llamacpp(src, path, eng)
        if server is None:
            raise SystemExit('both engines failed; see logs in ' + WORK)
    tunnel, url = start_tailscale(TS_KEY) if TS_KEY else start_tunnel()
    print_env(url, engine)
    say(f'running. Status line every {STATUS_EVERY_S} s. Logs in {WORK}.')
    keep_alive(server, tunnel, url, engine)


main()
