import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { DrizzleQueryError, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import { adminAuditLogs, users } from '../src/db/schema.js';
import { hashPassword, verifyPassword } from '../src/lib/password.js';
import { createInvites } from '../src/services/invite.js';
import { updateSettings } from '../src/services/setting.js';
import { createUser } from '../src/services/user.js';
import { onError } from '../src/middleware/error.js';
import type { AppContext } from '../src/types.js';

const app = createApp();
const db = createDb(env);
const password = "Local-test'密码-123";

async function request(path: string, method = 'GET', body?: unknown, token?: string) {
  const ctx = createExecutionContext();
  const response = await app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function login(username: string, value = password) {
  const res = await request('/api/auth/login', 'POST', { username, password: value });
  expect(res.status).toBe(200);
  const body = await res.json() as { data: { token: string } };
  expect(JSON.stringify(body)).not.toContain(value);
  expect(JSON.stringify(body)).not.toContain('passwordPlaintext');
  return body.data.token;
}

async function stored(username: string) {
  return (await db.select().from(users).where(eq(users.username, username)).get())!;
}

describe('deployment password storage', () => {
  it('allows only administrators to reveal passwords and records an audit without the password', async () => {
    const admin = await createUser(env, { username: 'reveal-admin', password, role: 'admin' });
    const user = await createUser(env, { username: 'reveal-user', password, role: 'user' });
    const path = `/api/admin/users/${user.id}/password/reveal`;
    expect((await request(path, 'POST')).status).toBe(401);
    const userToken = await login('reveal-user');
    expect((await request(path, 'POST', undefined, userToken)).status).toBe(403);
    const adminToken = await login('reveal-admin');
    const res = await request(path, 'POST', undefined, adminToken);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ data: { password } });
    const audit = await db.select().from(adminAuditLogs).where(eq(adminAuditLogs.action, 'user.password_view')).all();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: admin.id, target: `user#${user.id}` });
    expect(JSON.stringify(audit)).not.toContain(password);

    const legacy = await db.insert(users).values({ username: 'reveal-legacy', passwordHash: await hashPassword(password) })
      .returning({ id: users.id }).get();
    const missing = await request(`/api/admin/users/${legacy!.id}/password/reveal`, 'POST', undefined, adminToken);
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ data: { password: null } });
    expect((await request('/api/admin/users/999999/password/reveal', 'POST', undefined, adminToken)).status).toBe(404);
  });

  it('does not copy database-bound passwords into error logs or responses', async () => {
    const failing = new Hono<AppContext>();
    failing.onError(onError);
    failing.post('/password', () => {
      throw new DrizzleQueryError('UPDATE users SET password_plaintext = ?', [password], new Error('database unavailable'));
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await failing.request('/password', { method: 'POST' }, env);
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain(password);
      expect(logged).toHaveBeenCalled();
      expect(JSON.stringify(logged.mock.calls)).not.toContain(password);
      expect(JSON.stringify(logged.mock.calls)).toContain('parameters omitted');
    } finally {
      logged.mockRestore();
    }
  });

  it.each(['open', 'invite'] as const)('stores newly registered passwords in %s mode without returning them', async (mode) => {
    await updateSettings(env, { register_mode: mode });
    const invite = mode === 'invite'
      ? (await createInvites(env, 1, { count: 1, maxUses: 1, note: 'password storage test' }))[0]
      : undefined;
    const username = `plain-${mode}`;
    const res = await request('/api/auth/register', 'POST', { username, password, inviteCode: invite?.code });
    expect(res.status).toBe(201);
    const body = await res.text();
    expect(body).not.toContain(password);
    expect(body).not.toContain('passwordPlaintext');
    const row = await stored(username);
    expect(row.passwordPlaintext).toBe(password);
    expect(await verifyPassword(password, row.passwordHash)).toBe(true);
    await login(username);
  });

  it('keeps existing hash-only accounts usable without collecting passwords during login', async () => {
    await db.insert(users).values({ username: 'plain-legacy', passwordHash: await hashPassword(password) });
    await login('plain-legacy');
    expect((await stored('plain-legacy')).passwordPlaintext).toBeNull();
  });

  it('updates plaintext and hash together on change, rejects wrong old passwords, and revokes old sessions', async () => {
    await createUser(env, { username: 'plain-change', password, role: 'user' });
    const token = await login('plain-change');
    const next = 'Changed-test-password-234';
    const rejected = await request('/api/auth/password', 'PUT', { oldPassword: 'wrong', newPassword: next }, token);
    expect(rejected.status).toBe(401);
    expect((await stored('plain-change')).passwordPlaintext).toBe(password);
    const res = await request('/api/auth/password', 'PUT', { oldPassword: password, newPassword: next }, token);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(next);
    const row = await stored('plain-change');
    expect(row.passwordPlaintext).toBe(next);
    expect(await verifyPassword(next, row.passwordHash)).toBe(true);
    expect(await verifyPassword(password, row.passwordHash)).toBe(false);
    expect((await request('/api/auth/me', 'GET', undefined, token)).status).toBe(401);
    await login('plain-change', next);
  });

  it('stores admin-created and reset passwords without exposing them in user APIs', async () => {
    await createUser(env, { username: 'plain-admin', password, role: 'admin' });
    const token = await login('plain-admin');
    const created = await request('/api/admin/users', 'POST', { username: 'plain-managed', password }, token);
    expect(created.status).toBe(201);
    expect(await created.text()).not.toContain(password);
    const row = await stored('plain-managed');
    expect(row.passwordPlaintext).toBe(password);
    const userToken = await login('plain-managed');
    const next = 'Reset-test-password-345';
    const reset = await request(`/api/admin/users/${row.id}`, 'PUT', { password: next }, token);
    expect(reset.status).toBe(200);
    expect(await reset.text()).not.toContain(next);
    const updated = await stored('plain-managed');
    expect(updated.passwordPlaintext).toBe(next);
    expect(await verifyPassword(next, updated.passwordHash)).toBe(true);
    expect((await request('/api/auth/me', 'GET', undefined, userToken)).status).toBe(401);
    const newToken = await login('plain-managed', next);
    for (const [path, auth] of [['/api/admin/users', token], ['/api/auth/me', newToken]]) {
      const res = await request(path!, 'GET', undefined, auth);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(next);
      expect(body).not.toContain('passwordPlaintext');
      expect(body).not.toContain('password_plaintext');
    }
  });
});
