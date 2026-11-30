import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.PORT || 4176);
const publicUrl = process.env.RENDER_EXTERNAL_URL;
const origin = new URL(publicUrl || 'http://127.0.0.1:' + port).origin;
const originHost = new URL(origin).host;
const bindAddress = publicUrl ? '0.0.0.0' : '127.0.0.1';
const python = process.env.YTMP4_PYTHON || fileURLToPath(new URL('./.venv/bin/python', import.meta.url));
const jobs = new Map();
let converting = false;
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

function videoId(input) {
  if (typeof input !== 'string' || input.length > 2048) return;
  let url;
  try { url = new URL(input); } catch { return; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return;
  const [section, pathId, extra] = url.pathname.slice(1).split('/');
  let id;
  if (url.hostname === 'youtu.be' && !pathId) id = section;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    if (['shorts', 'live', 'embed'].includes(section) && !extra) id = pathId;
  }
  if (id && /^[\w-]{11}$/.test(id)) return id;
}

function run(args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let errors = '';
    const timer = setTimeout(() => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    }, timeout);
    child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-4000); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else reject(new Error(signal ? 'TIMEOUT' : errors));
    });
  });
}

const requestLimited = /confirm you.re not a bot|HTTP Error 429/i;
const audioFormats = 'ba[ext=m4a]/ba/b[ext=mp4][height<=720]/b';

async function convert(job) {
  try {
    job.dir = await mkdtemp(join(tmpdir(), 'youtube-m4a-'));
    job.file = join(job.dir, 'audio.m4a');
    const ffmpeg = process.env.YTMP4_FFMPEG || await run(['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], 10000);
    const args = [
      '-m', 'yt_dlp', '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress',
      '--js-runtimes', 'node:' + process.execPath, '--ffmpeg-location', ffmpeg,
      '--socket-timeout', '15', '--retries', '2', '--fragment-retries', '2',
      '--match-filter', publicUrl ? '!is_live & duration <= 1200' : '!is_live',
      '--max-filesize', publicUrl ? '80M' : '500M',
      '--extract-audio', '--audio-format', 'm4a',
      '-o', join(job.dir, 'audio.%(ext)s'),
    ];
    const url = 'https://www.youtube.com/watch?v=' + job.videoId;
    try {
      await run([...args, '-f', audioFormats, url], 600000);
    } catch (error) {
      if (!requestLimited.test(error.message)) throw error;
      await run([
        ...args, '--extractor-args', 'youtube:player_client=web_embedded',
        '-f', 'ba[ext=m4a]/ba/b[ext=mp4][protocol=https][height<=720]/' + audioFormats, url,
      ], 600000);
    }
    if (!(await stat(job.file)).size) throw new Error('EMPTY');
    job.state = 'ready';
  } catch (error) {
    console.error('Conversion failed:', error.message);
    job.state = 'failed';
    job.error = '이 영상을 가져올 수 없습니다. 영상이 공개되어 있는지 확인하거나 다른 링크로 다시 시도하세요.';
    if (/sign in/i.test(error.message)) {
      job.error = '유튜브에서 로그인 확인을 요구합니다. 로그인 없이 볼 수 있는 다른 공개 영상으로 시도하세요.';
    }
    if (requestLimited.test(error.message)) {
      job.error = '유튜브가 현재 네트워크의 다운로드 요청을 제한했습니다. 잠시 후 다시 시도하세요.';
    }
    if (error.message === 'TIMEOUT') job.error = '변환 시간이 초과되었습니다. 더 짧은 영상으로 다시 시도하세요.';
    if (/spawn|No module named/.test(error.message)) job.error = '변환 도구가 설치되지 않았습니다. 실행 파일을 다시 열어 주세요.';
    if (error.code === 'ENOENT' && job.file && !/spawn/.test(error.message)) {
      job.error = publicUrl
        ? 'M4A 파일을 만들지 못했습니다. 20분 이하의 용량이 작은 공개 영상으로 다시 시도하세요.'
        : 'M4A 파일을 만들지 못했습니다. 용량이 작은 공개 영상으로 다시 시도하세요.';
    }
  } finally {
    converting = false;
    setTimeout(() => {
      jobs.delete(job.id);
      if (job.dir) rm(job.dir, { recursive: true, force: true }).catch(console.error);
    }, 30 * 60 * 1000).unref();
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { status: 'ok' });
    if (req.headers.host !== originHost) return json(res, 403, { error: '변환기의 공식 주소로 접속하세요.' });
    const path = new URL(req.url, origin).pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, mime] = assets.get(path);
      res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
      return res.end(await readFile(new URL('./public/' + file, import.meta.url)));
    }
    if (req.method === 'POST' && path === '/api/jobs') {
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
        return json(res, 403, { error: '변환 페이지에서 요청해 주세요.' });
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return json(res, 413, { error: '링크가 너무 깁니다.' });
      }
      let input;
      try { input = JSON.parse(body)?.url; } catch {}
      const id = videoId(input);
      if (!id) return json(res, 400, { error: '유튜브 영상 또는 쇼츠 링크를 입력하세요.' });
      if (converting) return json(res, 409, { error: '다른 영상이 변환 중입니다. 잠시 후 다시 시도하세요.' });
      const job = { id: randomUUID(), videoId: id, state: 'working' };
      jobs.set(job.id, job);
      converting = true;
      void convert(job);
      return json(res, 202, { id: job.id });
    }
    const match = path.match(/^\/api\/jobs\/([a-f0-9-]+)(\/download)?$/);
    if (req.method === 'GET' && match) {
      const job = jobs.get(match[1]);
      if (!job) return json(res, 404, { error: '다운로드 시간이 만료되었습니다. 다시 변환해 주세요.' });
      if (!match[2]) return json(res, 200, { state: job.state, error: job.error });
      if (job.state !== 'ready') return json(res, 409, { error: '아직 파일을 다운로드할 수 없습니다.' });
      res.writeHead(200, {
        'Content-Type': 'audio/mp4',
        'Content-Length': (await stat(job.file)).size,
        'Content-Disposition': 'attachment; filename="youtube-' + job.videoId + '.m4a"',
      });
      return await pipeline(createReadStream(job.file), res);
    }
    return json(res, 404, { error: '페이지를 찾을 수 없습니다.' });
  } catch (error) {
    if (res.headersSent) return res.destroy();
    console.error(error);
    return json(res, 500, { error: '서버에서 오류가 발생했습니다. 다시 시도하세요.' });
  }
});

server.listen(port, bindAddress, () => console.log(origin));
