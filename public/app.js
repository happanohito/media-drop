const form = document.querySelector('#convert-form');
const url = document.querySelector('#url');
const paste = document.querySelector('#paste');
const submit = document.querySelector('#submit');
const result = document.querySelector('#result');
const status = document.querySelector('#status');
const detail = document.querySelector('#detail');
const progress = document.querySelector('#progress');
const save = document.querySelector('#save');
const states = {
  starting: ['読み込み中', '動画情報を取得しています。'],
  downloading: ['動画を取得中', 'ファイルの取得が終わるまでお待ちください。'],
  converting: ['変換中', '選んだファイル形式に変換しています。'],
  ready: ['保存できます', ''],
  error: ['処理できませんでした', ''],
};

function render(job) {
  const [title, description] = states[job.state];
  const message = job.error ?? job.filename ?? description;
  result.dataset.state = job.state;
  if (status.textContent !== title) status.textContent = title;
  if (detail.textContent !== message) detail.textContent = message;
  progress.hidden = !['starting', 'downloading', 'converting'].includes(job.state);
  if (Number.isFinite(job.progress)) progress.value = job.progress;
  else progress.removeAttribute('value');
  save.hidden = job.state !== 'ready';
  if (job.state === 'ready') save.href = `/api/jobs/${job.id}/file`;
  else save.removeAttribute('href');
}

async function fetchJob(path, options) {
  const response = await fetch(path, options);
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('アプリに接続できませんでした。');
  }
  const job = await response.json();
  if (!response.ok) throw new Error(job.error);
  return job;
}

function enableForm(enabled) {
  for (const field of form.elements) field.disabled = !enabled;
  submit.textContent = enabled ? '変換する' : '処理中…';
}

if (navigator.clipboard?.readText) {
  paste.hidden = false;
  paste.addEventListener('click', async () => {
    try {
      url.value = (await navigator.clipboard.readText()).trim();
    } catch {
      url.select();
    }
    url.focus();
  });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  enableForm(false);
  render({ state: 'starting' });

  try {
    let job = await fetchJob('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
    });
    render(job);
    while (!['ready', 'error'].includes(job.state)) {
      await new Promise((resolve) => setTimeout(resolve, 850));
      job = await fetchJob(`/api/jobs/${job.id}`);
      render(job);
    }
  } catch (error) {
    render({
      state: 'error',
      error: error instanceof TypeError ? 'アプリとの接続が切れました。起動状態を確認してください。' : error.message,
    });
  } finally {
    enableForm(true);
  }
});
