import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const lifetime = 24 * 60 * 60 * 1000;
const cookieName = '__Host-media-drop';
const newToken = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');

export function hashAdminPassword(password) {
  if (Buffer.byteLength(password) < 16 || Buffer.byteLength(password) > 1024) {
    throw new Error('Admin password must be between 16 and 1024 bytes');
  }
  const salt = randomBytes(32);
  return `scrypt:${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}

export async function createAccess(origin) {
  const verifier = /^scrypt:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(process.env.ADMIN_PASSWORD_VERIFIER ?? '');
  if (!verifier) throw new Error('A valid ADMIN_PASSWORD_VERIFIER is required with PUBLIC_ORIGIN');
  const salt = Buffer.from(verifier[1], 'hex');
  const passwordDigest = Buffer.from(verifier[2], 'hex');
  const stateFile = process.env.INVITE_STATE_FILE ?? './data/invites.json';
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  let invites = new Map();
  try {
    invites = new Map(JSON.parse(await readFile(stateFile, 'utf8')).map((invite) => [invite.id, invite]));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const admins = new Map();
  const attempts = new Map();
  let pending = Promise.resolve();

  // Serialize redemption and revocation and publish the new state only after saving it.
  function updateInvites(change) {
    const update = pending.then(async () => {
      const next = new Map([...invites].filter(([, invite]) => invite.expiresAt > Date.now()));
      const result = change(next);
      if (!result) return;
      const temporary = `${stateFile}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify([...next.values()]), { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, stateFile);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      invites = next;
      return result;
    });
    pending = update.catch(() => {});
    return update;
  }

  function setSession(response, value, expiresAt) {
    const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    response.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`);
  }

  function session(request) {
    const token = request.headers.cookie?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    if (!token) return;
    const [id, secret] = token.split('.');
    if (!secret) return;
    const key = digest(secret);
    if (id === 'admin' && admins.get(key) > Date.now()) return { kind: 'admin', id: 'admin', key };
    const invite = invites.get(id);
    if (invite && !invite.revokedAt && invite.expiresAt > Date.now() && invite.sessionHash === key) {
      return { kind: 'guest', id };
    }
  }

  function login(response, remoteAddress, suppliedPassword) {
    const now = Date.now();
    for (const [key, attempt] of attempts) if (attempt.until <= now) attempts.delete(key);
    const attempt = attempts.get(remoteAddress) ?? { count: 0, until: now + 60_000 };
    if (attempt.count >= 10) return 429;
    if (typeof suppliedPassword !== 'string' || Buffer.byteLength(suppliedPassword) > 1024 ||
        !timingSafeEqual(passwordDigest, scryptSync(suppliedPassword, salt, passwordDigest.length))) {
      attempt.count += 1;
      attempts.set(remoteAddress, attempt);
      return 401;
    }
    attempts.delete(remoteAddress);
    for (const [key, expiresAt] of admins) if (expiresAt <= now) admins.delete(key);
    const token = newToken();
    admins.set(digest(token), now + lifetime);
    setSession(response, `admin.${token}`, now + lifetime);
    return 200;
  }

  return {
    session,
    login,
    logout(response, current) {
      admins.delete(current.key);
      setSession(response, '', 0);
    },
    list() {
      return [...invites.values()].filter((invite) => invite.expiresAt > Date.now()).reverse()
        .map(({ id, createdAt, expiresAt, usedAt, revokedAt }) => ({ id, createdAt, expiresAt, usedAt, revokedAt }));
    },
    issue() {
      return updateInvites((next) => {
        const id = randomUUID();
        const token = newToken();
        const createdAt = Date.now();
        const expiresAt = createdAt + lifetime;
        next.set(id, { id, createdAt, expiresAt, inviteHash: digest(token) });
        return { id, url: `${origin}/invite#${id}.${token}`, expiresAt };
      });
    },
    async redeem(response, credential) {
      if (typeof credential !== 'string' || !/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(credential)) return false;
      const [id, token] = credential.split('.');
      const secret = newToken();
      const redeemed = await updateInvites((next) => {
        const invite = next.get(id);
        if (!invite || invite.usedAt || invite.revokedAt || invite.inviteHash !== digest(token)) return;
        const { inviteHash, ...record } = invite;
        next.set(id, { ...record, usedAt: Date.now(), sessionHash: digest(secret) });
        return invite;
      });
      if (!redeemed) return false;
      setSession(response, `${id}.${secret}`, redeemed.expiresAt);
      return true;
    },
    revoke(id) {
      return updateInvites((next) => {
        const invite = next.get(id);
        if (!invite) return false;
        const { inviteHash, sessionHash, ...record } = invite;
        next.set(id, { ...record, revokedAt: invite.revokedAt ?? Date.now() });
        return true;
      });
    },
  };
}
