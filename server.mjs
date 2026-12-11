import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createAccess } from './access.mjs';

const address = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const publicOrigin = process.env.PUBLIC_ORIGIN;
if (publicOrigin && (!publicOrigin.startsWith('https://') || new URL(publicOrigin).origin !== publicOrigin)) {
  throw new Error('PUBLIC_ORIGIN must be an HTTPS origin without a trailing slash');
}
const publicHost = publicOrigin ? new URL(publicOrigin).host : undefined;
const access = publicOrigin ? await createAccess(publicOrigin) : undefined;
// Keep the verifier out of the environment inherited by media subprocesses.
delete process.env.ADMIN_PASSWORD_VERIFIER;
const localHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const downloader = process.env.YT_DLP ?? 'yt-dlp';
const ffmpegLocation = process.env.FFMPEG_LOCATION;
const uploadLimit = 512 * 1024 * 1024;
const resultLifetime = 30 * 60 * 1000;
const conversionTimeout = 30 * 60 * 1000;
const formats = {
  mp3: { type: 'audio/mpeg', audio: true, codecs: ['-c:a', 'libmp3lame', '-q:a', '2'] },
  m4a: { type: 'audio/mp4', audio: true, codecs: ['-c:a', 'aac', '-b:a', '192k'] },
  wav: { type: 'audio/wav', audio: true, codecs: ['-c:a', 'pcm_s16le'] },
  mp4: {
    type: 'video/mp4',
    codecs: ['-c:v', 'libx264', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart'],
  },
  webm: { type: 'video/webm', codecs: ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-c:a', 'libopus'] },
};
const inputFormats = 'mov,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg,mp3,wav,flac,aac,aiff,ac3,eac3,ape,amr,caf';
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const accessAssets = {
  '/admin': ['access.html', 'text/html; charset=utf-8'],
  '/invite': ['access.html', 'text/html; charset=utf-8'],
  '/access': ['access.html', 'text/html; charset=utf-8'],
  '/access.js': ['access.js', 'text/javascript; charset=utf-8'],
};
const jobs = new Map();
let activeJob;
let stopping = false;

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function publicJob(job) {
  const { id, state, progress, filename, error } = job;
  return { id, state, progress, filename, error };
}

function mediaUrl(value) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return;
  }
}

async function requestData(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 8192) chunks.push(chunk);
  }
  if (size > 8192) throw new Error('Request too large');
  return JSON.parse(Buffer.concat(chunks).toString());
}

function conversionError(output) {
  if (/ffmpeg.*not found|ffprobe.*not found|ffmpeg-location.*does not exist/i.test(output)) {
    return 'FFmpeg と ffprobe をインストールして、もう一度お試しください。';
  }
  if (/private video|sign.in|log.in|login required|authentication|DRM/i.test(output)) {
    return 'この動画はアクセス制限があるため取得できませんでした。';
  }
  if (/unsupported url|no video could be found/i.test(output)) {
    return 'このページから動画を取得できませんでした。対応サイトの個別動画URLを入力してください。';
  }
  return '動画を取得または変換できませんでした。URLと動画の公開状況を確認してください。';
}

function runDownloader(job, url) {
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--playlist-items', '1',
    '--no-simulate', '--no-colors', '--newline', '--progress', '--socket-timeout', '20',
    '--js-runtimes', `node:${process.execPath}`,
    '--progress-template', 'download:progress:%(progress._percent_str)s',
    '--progress-template', 'postprocess:processing',
    '--print', 'after_move:title:%(title)j',
    '-o', join(job.directory, 'media.%(ext)s'),
  ];
  if (ffmpegLocation) args.push('--ffmpeg-location', ffmpegLocation);

  if (formats[job.format].audio) {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', job.format, '--audio-quality', '0');
  } else {
    const [video, audio] = job.format === 'mp4' ? ['mp4', 'm4a'] : ['webm', 'webm'];
    args.push(
      '-f', `bv[ext=${video}]+ba[ext=${audio}]/b[ext=${video}]/bv+ba/b`,
      '--recode-video', job.format,
    );
  }
  args.push('--', url);

  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(downloader, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: grouped });
    let title;
    let errors = '';
    let timedOut = false;
    job.stop = () => {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') console.error(error);
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      job.stop();
    }, conversionTimeout);

    const onLine = (line) => {
      if (line.startsWith('progress:')) {
        const percent = Number.parseFloat(line.slice('progress:'.length));
        job.state = 'downloading';
        job.progress = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null;
      } else if (line === 'processing') {
        job.state = 'converting';
        job.progress = null;
      } else if (line.startsWith('title:')) {
        try {
          title = JSON.parse(line.slice('title:'.length));
        } catch {
          // A missing title is handled when naming the finished file.
        }
      } else {
        errors = (errors + '\n' + line).slice(-4000);
      }
    };
    createInterface({ input: child.stdout }).on('line', onLine);
    createInterface({ input: child.stderr }).on('line', onLine);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(new Error(error.code === 'ENOENT'
        ? 'yt-dlp が見つかりません。インストール手順を確認してください。'
        : 'yt-dlp を起動できませんでした。'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      delete job.stop;
      if (timedOut) reject(new Error('処理が30分を超えたため中断しました。'));
      else if (code !== 0) reject(new Error(conversionError(errors)));
      else resolve(title);
    });
  });
}

function runEncoder(job, input, output) {
  const format = formats[job.format];
  const streams = format.audio ? ['-map', '0:a:0'] : ['-map', '0:V:0', '-map', '0:a:0?'];
  const args = ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-format_whitelist', inputFormats,
    '-i', input, ...streams, ...format.codecs, output];

  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: 'ignore', timeout: conversionTimeout, killSignal: 'SIGKILL',
    });
    job.stop = () => child.kill('SIGKILL');
    child.once('error', (error) => reject(new Error(error.code === 'ENOENT'
      ? 'FFmpeg が見つかりません。'
      : 'FFmpeg を起動できませんでした。')));
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else if (signal === 'SIGKILL') reject(new Error('エンコードが中断されました。'));
      else reject(new Error('このファイルを選択した形式に変換できませんでした。ファイル形式を確認してください。'));
    });
  });
}

async function convert(job, produce) {
  try {
    job.directory = await mkdtemp(join(tmpdir(), 'media-download-'));
    if (stopping) throw new Error('アプリを終了しています。');
    job.file = join(job.directory, `media.${job.format}`);
    const title = await produce();
    const result = await stat(job.file).catch(() => null);
    if (!result?.isFile() || result.size === 0) {
      throw new Error('選択した形式のファイルを作成できませんでした。');
    }

    const cleaned = (typeof title === 'string' ? title : '')
      .replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_')
      .trim().replace(/\.+$/, '');
    const name = [...cleaned].slice(0, 60).join('').trim() || 'download';
    job.filename = `${name}.${job.format}`;
    job.size = result.size;
    job.state = 'ready';
  } catch (error) {
    job.state = 'error';
    job.error = error.code ? '一時ファイルを作成できませんでした。' : error.message;
    await removeFiles(job);
  } finally {
    delete job.stop;
    job.expires = Date.now() + resultLifetime;
    activeJob = undefined;
  }
}

function startJob(format, owner, produce) {
  const job = { id: randomUUID(), format, owner, state: 'starting', progress: null, transfers: 0 };
  activeJob = job;
  jobs.set(job.id, job);
  job.task = convert(job, () => produce(job));
  return job;
}

async function receiveFile(job, request, response, title) {
  const input = join(job.directory, 'input');
  job.stop = () => request.destroy();
  await pipeline(request, createWriteStream(input, { flags: 'wx' }));
  if (stopping) throw new Error('アプリを終了しています。');
  job.state = 'converting';
  json(response, 202, publicJob(job));
  await runEncoder(job, input, job.file);
  await rm(input);
  return title;
}

async function removeFiles(job) {
  if (job.directory) {
    try {
      await rm(job.directory, { recursive: true, force: true });
      job.directory = undefined;
    } catch (error) {
      console.error('Temporary file cleanup:', error.message);
    }
  }
}

setInterval(async () => {
  for (const job of jobs.values()) {
    if (job.expires <= Date.now() && !job.transfers) {
      await removeFiles(job);
      if (!job.directory) jobs.delete(job.id);
    }
  }
}, 60_000).unref();

async function sendAsset(response, [file, type]) {
  const body = await readFile(new URL(`./public/${file}`, import.meta.url));
  response.writeHead(200, { 'Content-Type': type });
  response.end(body);
}

async function handleAccess(request, response, pathname, current) {
  if (request.method === 'GET' && Object.hasOwn(accessAssets, pathname)) {
    return sendAsset(response, accessAssets[pathname]);
  }
  if (request.method === 'POST' && pathname === '/api/invite/redeem') {
    const data = await requestData(request).catch(() => null);
    const session = access.session(request);
    if (session?.kind !== 'admin' && !await access.redeem(response, data?.token)) {
      return json(response, 403, { error: 'この招待リンクは無効、使用済み、または期限切れです。' });
    }
    return json(response, 200, {});
  }
  if (request.method === 'POST' && pathname === '/api/admin/login') {
    const data = await requestData(request).catch(() => null);
    const status = access.login(response, request.socket.remoteAddress, data?.password);
    const error = status === 429 ? 'ログイン試行が多すぎます。しばらく待ってからお試しください。'
      : 'パスワードが正しくありません。';
    return json(response, status, status === 200 ? {} : { error });
  }
  if (current?.kind !== 'admin') return json(response, 401, { error: '管理者ログインが必要です。' });

  if (request.method === 'POST' && pathname === '/api/admin/logout') {
    access.logout(response, current);
    return json(response, 200, {});
  }
  if (pathname === '/api/admin/invites') {
    if (request.method === 'GET') return json(response, 200, access.list());
    if (request.method === 'POST') return json(response, 201, await access.issue());
  }
  const revoke = pathname.match(/^\/api\/admin\/invites\/([a-f0-9-]{36})$/);
  if (request.method === 'DELETE' && revoke) {
    if (await access.revoke(revoke[1])) return json(response, 200, {});
    return json(response, 404, { error: '招待が見つかりません。' });
  }
  return json(response, 404, { error: 'ページが見つかりません。' });
}

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");

  const pathname = request.url.split('?')[0];
  const host = request.headers.host;
  const origin = request.headers.origin;
  if (request.method === 'GET' && pathname === '/healthz' && localHosts.includes(host)) {
    return json(response, 200, { ok: true });
  }
  const allowedHost = access ? host === publicHost : localHosts.includes(host);
  const expectedOrigin = publicOrigin ?? `http://${host}`;
  const requiresOrigin = access && !['GET', 'HEAD'].includes(request.method);
  if (!allowedHost || ((origin || requiresOrigin) && origin !== expectedOrigin)) {
    return json(response, 403, { error: '設定されたアドレスからアクセスしてください。' });
  }

  const current = access?.session(request);
  if (access) {
    if (Object.hasOwn(accessAssets, pathname) || pathname.startsWith('/api/admin/') || pathname === '/api/invite/redeem') {
      return handleAccess(request, response, pathname, current);
    }
    const publicStyle = request.method === 'GET' && pathname === '/style.css';
    if (!current && !publicStyle) {
      if (request.method === 'GET' && pathname === '/') {
        response.writeHead(303, { Location: '/access' });
        return response.end();
      }
      return json(response, 401, { error: '招待の期限切れまたは無効化により利用できません。' });
    }
  }

  if (request.method === 'GET' && Object.hasOwn(assets, pathname)) {
    return sendAsset(response, assets[pathname]);
  }

  if (request.method === 'POST' && pathname === '/api/jobs') {
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(response, 415, { error: 'リクエストの形式を確認してください。' });
    }
    const data = await requestData(request).catch(() => null);
    if (access && !access.session(request)) {
      return json(response, 401, { error: '招待の期限切れまたは無効化により利用できません。' });
    }
    const url = mediaUrl(data?.url);
    if (!url || typeof data.format !== 'string' || !Object.hasOwn(formats, data.format)) {
      return json(response, 400, { error: '動画URLとファイル形式を確認してください。' });
    }
    if (stopping) {
      return json(response, 503, { error: 'アプリを終了しています。' });
    }
    if (activeJob) {
      return json(response, 409, { error: '別の動画を処理中です。完了してからお試しください。' });
    }
    const job = startJob(data.format, current?.id, (job) => runDownloader(job, url));
    return json(response, 202, publicJob(job));
  }

  if (request.method === 'POST' && pathname === '/api/jobs/file') {
    if (request.headers['content-type'] !== 'application/octet-stream') {
      return json(response, 415, { error: 'ファイルの送信形式を確認してください。' });
    }
    const format = new URLSearchParams(request.url.split('?')[1]).get('format');
    const size = Number(request.headers['content-length']);
    if (!Object.hasOwn(formats, format) || !Number.isSafeInteger(size) || size <= 0) {
      return json(response, 400, { error: '空でないファイルと出力形式を選んでください。' });
    }
    if (size > uploadLimit) return json(response, 413, { error: 'ファイルは512 MB以下にしてください。' });
    if (stopping) return json(response, 503, { error: 'アプリを終了しています。' });
    if (activeJob) return json(response, 409, { error: '別のファイルを処理中です。完了してからお試しください。' });

    let title;
    try {
      title = decodeURIComponent(request.headers['x-file-name'] ?? '').replace(/\.[^.]+$/, '');
    } catch {
      return json(response, 400, { error: 'ファイル名を読み取れませんでした。' });
    }
    const job = startJob(format, current?.id, (job) => receiveFile(job, request, response, title));
    await job.task;
    if (!response.headersSent && !response.destroyed) return json(response, 500, { error: job.error });
    return;
  }

  const route = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)(\/file)?$/);
  if (request.method === 'GET' && route) {
    const job = jobs.get(route[1]);
    if (!job || job.owner !== current?.id || job.expires <= Date.now()) {
      return json(response, 404, { error: 'ファイルの保存期限が切れました。もう一度変換してください。' });
    }
    if (!route[2]) return json(response, 200, publicJob(job));
    if (job.state !== 'ready') {
      return json(response, 409, { error: 'ファイルはまだダウンロードできません。' });
    }

    job.transfers += 1;
    const encodedName = encodeURIComponent(job.filename).replace(/['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    try {
      response.writeHead(200, {
        'Content-Type': formats[job.format].type,
        'Content-Length': job.size,
        'Content-Disposition': `attachment; filename="download.${job.format}"; filename*=UTF-8''${encodedName}`,
      });
      await pipeline(createReadStream(job.file), response);
    } finally {
      job.transfers -= 1;
    }
    return;
  }

  json(response, 404, { error: 'ページが見つかりません。' });
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    if (!response.headersSent) json(response, 500, { error: '処理中にエラーが発生しました。' });
    else response.destroy();
    if (!['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(error.code)) console.error(error);
  });
});
server.listen(port, address, () => console.log(`Media Drop: ${publicOrigin ?? `http://127.0.0.1:${port}`}`));

function shutdown() {
  if (stopping) return;
  stopping = true;
  activeJob?.stop?.();
  server.close(async () => {
    await activeJob?.task;
    await Promise.all([...jobs.values()].map(removeFiles));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
