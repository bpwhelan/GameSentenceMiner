// Run after npm run build:tauri. No OCR providers or user game windows are used.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {nativeExecutable, root} from './native-paths.mjs';

if (process.platform !== 'win32') throw Error('This fixture uses Windows Graphics Capture.');
const desktop = nativeExecutable();
const binary = path.join(path.dirname(desktop), 'gsm-replay.exe');
const ffmpeg = path.resolve(process.argv[2] || path.join(process.env.APPDATA, 'GameSentenceMiner', 'ffmpeg', 'ffmpeg.exe'));
await Promise.all([fs.access(binary), fs.access(ffmpeg)]);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-ocr-pipe-'));
const control = path.join(dir, 'control.json');
const stop = path.join(dir, 'stop');
const result = path.join(dir, 'fixture.json');
const fixture = spawn(desktop, [], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: {...process.env, GSM_APP_ROOT: root, GSM_SMOKE_SUITE: 'capture-fixture', GSM_SMOKE_TEST: '1',
        GSM_PROFILE_DIR: path.join(dir, 'profile'), GSM_TEST_RESULT: path.join(dir, 'exit.json'),
        GSM_FIXTURE_CONTROL: control, GSM_FIXTURE_RESULT: result, GSM_FIXTURE_STOP: stop},
});
const exited = once(fixture, 'close');
try {
    let hwnd;
    for (let i = 0; i < 200 && fixture.exitCode === null; i++) {
        const raw = await fs.readFile(result, 'utf8').catch(() => '');
        if (raw) { hwnd = JSON.parse(raw).hwnd; break; }
        await sleep(100);
    }
    if (!hwnd) throw Error('Capture fixture did not open.');
    await fs.writeFile(control, JSON.stringify({width: 1920, height: 1080, color: '#62afbf'}));
    await sleep(750);
    const options = {
        source_id: `windows:window:0x${hwnd.toString(16).toUpperCase()}:${fixture.pid}`,
        directory: path.join(dir, 'replay'), ffmpeg, fps: 15, replay_seconds: 12, audio: false,
    };
    const test = spawn('cargo', ['test', '--locked', '-p', 'gsm-desktop', 'native_ocr_pipe_benchmark',
        '--', '--ignored', '--nocapture', '--test-threads=1'], {
        cwd: root, windowsHide: true, stdio: 'inherit',
        env: {...process.env, GSM_OCR_PIPE_BENCH: JSON.stringify({binary, options, hwnd})},
    });
    const [code] = await once(test, 'close');
    if (code !== 0) throw Error(`Capture benchmark failed (${code})`);
} finally {
    await fs.writeFile(stop, '');
    await exited;
    await fs.rm(dir, {recursive: true, force: true});
}
