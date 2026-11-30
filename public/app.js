const form = document.querySelector('#convert-form');
const url = document.querySelector('#url');
const file = document.querySelector('#file');
const urlSource = document.querySelector('#url-source');
const fileSource = document.querySelector('#file-source');
const paste = document.querySelector('#paste');
const submit = document.querySelector('#submit');
const result = document.querySelector('#result');
const status = document.querySelector('#status');
const detail = document.querySelector('#detail');
const progress = document.querySelector('#progress');
const save = document.querySelector('#save');
const states = {
  starting: ['読み込み中', '動画情報を取得しています。'],
  uploading: ['ファイルを送信中', '送信が終わると変換が始まります。'],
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
  progress.hidden = !['starting', 'uploading', 'downloading', 'converting'].includes(job.state);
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
  if (enabled) updateSource();
  submit.textContent = enabled ? '変換する' : '処理中…';
}

function updateSource() {
  const local = form.elements.source.value === 'file';
  urlSource.hidden = local;
  url.disabled = local;
  paste.disabled = local;
  url.required = !local;
  fileSource.hidden = !local;
  file.disabled = !local;
  file.required = local;
}

for (const option of form.elements.source) option.addEventListener('change', updateSource);
updateSource();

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
  const { source, format } = form.elements;
  const selectedFormat = format.value;
  const local = source.value === 'file';
  const input = file.files[0];
  if (local && (!input?.size || input.size > 512 * 1024 * 1024)) {
    render({ state: 'error', error: '空でない512 MB以下のファイルを選んでください。' });
    return;
  }
  enableForm(false);
  render({ state: local ? 'uploading' : 'starting' });

  try {
    let job = local
      ? await fetchJob(`/api/jobs/file?format=${encodeURIComponent(selectedFormat)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(input.name) },
        body: input,
      })
      : await fetchJob('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.value, format: selectedFormat }),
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
