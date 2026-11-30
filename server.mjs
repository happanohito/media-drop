import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';

const address = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const downloader = process.env.YT_DLP ?? 'yt-dlp';
const ffmpegLocation = process.env.FFMPEG_LOCATION;
const resultLifetime = 30 * 60 * 1000;
const conversionTimeout = 30 * 60 * 1000;
const formats = {
  mp3: { type: 'audio/mpeg', audio: true },
  m4a: { type: 'audio/mp4', audio: true },
  wav: { type: 'audio/wav', audio: true },
  mp4: { type: 'video/mp4' },
  webm: { type: 'video/webm' },
};
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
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

async function convert(job, url) {
  try {
    job.directory = await mkdtemp(join(tmpdir(), 'media-download-'));
    if (stopping) throw new Error('アプリを終了しています。');
    const title = await runDownloader(job, url);
    job.file = join(job.directory, `media.${job.format}`);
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
    job.expires = Date.now() + resultLifetime;
    activeJob = undefined;
  }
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

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");

  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const origin = request.headers.origin;
  if (!allowedHosts.includes(request.headers.host) ||
      (origin && origin !== `http://${request.headers.host}`)) {
    return json(response, 403, { error: 'ローカルアドレスからアクセスしてください。' });
  }

  const pathname = request.url.split('?')[0];
  if (request.method === 'GET' && Object.hasOwn(assets, pathname)) {
    const [file, type] = assets[pathname];
    const body = await readFile(new URL(`./public/${file}`, import.meta.url));
    response.writeHead(200, { 'Content-Type': type });
    return response.end(body);
  }

  if (request.method === 'POST' && pathname === '/api/jobs') {
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(response, 415, { error: 'リクエストの形式を確認してください。' });
    }
    const data = await requestData(request).catch(() => null);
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
    const job = { id: randomUUID(), format: data.format, state: 'starting', progress: null, transfers: 0 };
    activeJob = job;
    jobs.set(job.id, job);
    job.task = convert(job, url);
    return json(response, 202, publicJob(job));
  }

  const route = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)(\/file)?$/);
  if (request.method === 'GET' && route) {
    const job = jobs.get(route[1]);
    if (!job || job.expires <= Date.now()) {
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
server.listen(port, address, () => console.log(`Media Drop: http://127.0.0.1:${port}`));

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
