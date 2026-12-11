const title = document.querySelector('#access-title');
const message = document.querySelector('#access-message');
const adminLink = document.querySelector('#admin-link');
const panel = document.querySelector('#admin-panel');
const loginForm = document.querySelector('#login-form');
const password = document.querySelector('#admin-password');
const management = document.querySelector('#invite-management');
const issue = document.querySelector('#issue-invite');
const issued = document.querySelector('#issued-invite');
const inviteUrl = document.querySelector('#invite-url');
const inviteList = document.querySelector('#invite-list');
const empty = document.querySelector('#empty-invites');
const formatDate = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
let issuedId;

async function api(path, method = 'GET', body) {
  const options = { method };
  if (body) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(`/api/${path}`, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin() {
  title.textContent = '管理者ログイン';
  message.textContent = '';
  loginForm.hidden = false;
  management.hidden = true;
  issued.hidden = true;
  inviteUrl.value = '';
  issuedId = undefined;
}

function showError(error) {
  if (error.status === 401 && !management.hidden) showLogin();
  message.textContent = error.status ? error.message : '接続できませんでした。もう一度お試しください。';
}

async function withButton(button, action) {
  button.disabled = true;
  message.textContent = '';
  try {
    await action();
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
}

async function showInvites() {
  const invites = await api('admin/invites');
  title.textContent = '招待管理';
  loginForm.hidden = true;
  management.hidden = false;
  empty.hidden = invites.length > 0;
  inviteList.replaceChildren();
  for (const invite of invites) {
    const item = document.createElement('li');
    const info = document.createElement('div');
    const label = document.createElement('strong');
    const dates = document.createElement('small');
    label.textContent = invite.revokedAt ? '無効化済み' : invite.usedAt ? '使用済み' : '未使用';
    dates.textContent = `ID ${invite.id.slice(0, 8)} ／ 発行 ${formatDate.format(invite.createdAt)} ／ 期限 ${formatDate.format(invite.expiresAt)}`;
    info.append(label, dates);
    item.append(info);
    if (!invite.revokedAt) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = '無効化';
      button.addEventListener('click', () => withButton(button, async () => {
        await api(`admin/invites/${invite.id}`, 'DELETE');
        if (issuedId === invite.id) {
          issued.hidden = true;
          inviteUrl.value = '';
          issuedId = undefined;
        }
        message.textContent = '招待を無効化しました。';
        await showInvites();
      }));
      item.append(button);
    }
    inviteList.append(item);
  }
}

if (location.pathname === '/admin') {
  adminLink.hidden = true;
  panel.hidden = false;
  title.textContent = '招待管理';
  message.textContent = '';
  showInvites().catch((error) => {
    showLogin();
    if (error.status !== 401) showError(error);
  });

  loginForm.addEventListener('submit', (event) => {
    event.preventDefault();
    withButton(event.submitter, async () => {
      try {
        await api('admin/login', 'POST', { password: password.value });
        await showInvites();
      } finally {
        password.value = '';
      }
    });
  });
  issue.addEventListener('click', () => withButton(issue, async () => {
    const invite = await api('admin/invites', 'POST');
    issuedId = invite.id;
    inviteUrl.value = invite.url;
    issued.hidden = false;
    inviteUrl.select();
    message.textContent = `招待 ${invite.id.slice(0, 8)} を発行しました。期限は ${formatDate.format(invite.expiresAt)} です。`;
    await showInvites();
  }));
  const copy = document.querySelector('#copy-invite');
  copy.addEventListener('click', () => withButton(copy, async () => {
    inviteUrl.select();
    await navigator.clipboard.writeText(inviteUrl.value);
    message.textContent = 'リンクをコピーしました。';
  }));
  const logout = document.querySelector('#logout');
  logout.addEventListener('click', () => withButton(logout, async () => {
    await api('admin/logout', 'POST');
    showLogin();
  }));
} else if (location.pathname === '/invite') {
  adminLink.hidden = true;
  title.textContent = '招待を確認中';
  message.textContent = '';
  const token = location.hash.slice(1);
  api('invite/redeem', 'POST', { token }).then(() => location.replace('/')).catch((error) => {
    title.textContent = '招待を開けませんでした';
    showError(error);
  });
}
