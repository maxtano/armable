import { afterEach, describe, expect, it } from 'vitest';
import { Auth } from './auth';
import { MemoryStore } from './store';
import { assistant, Browser, openTab, startApp } from './testkit';

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close().catch(() => {}); });
const del = (b: Browser, path: string) => b.request('DELETE', path);

describe('access keys, for agent apps that cannot sign in', () => {
  it('works as a Bearer token on the MCP endpoint, limited to what the person chose, until revoked', async () => {
    const app = await startApp(); closers.push(() => app.close());
    const person = new Browser(app.base);
    await person.signUp();
    const tab = await openTab(person, 'ardupilot'); closers.push(() => tab.close());

    const made = await person.post('/api/keys', { name: 'Qwen3 <local>', scopes: ['observe'], days: 30 });
    expect(made.status).toBe(200);
    expect(made.json.key).toMatch(/^arm_[\w-]{43}$/);
    expect(made.json).toMatchObject({ name: 'Qwen3 local', scopes: ['observe'], hint: made.json.key.slice(-4) });
    expect(made.json.expiresAt - made.json.createdAt).toBe(30 * 86400_000);

    const qwen = await assistant(app.base, made.json.key, 'any client name');
    closers.push(() => qwen.close());
    await qwen.call('read', { ids: ['settings.load'] });
    expect((await qwen.call('read', { ids: ['battery.voltage'] })).values[0].value).toBe(15.8);
    // Read only: it cannot propose or edit.
    expect((await qwen.call('propose_change', { changes: [{ id: 'param.RTL_ALT', value: 2000 }] })).error.code).toBe('not_allowed');
    expect((await qwen.call('edit', { create: { kind: 'file', name: 'n' }, content: 'x' })).error.code).toBe('not_allowed');
    // The activity names the key, so the person sees which app did what.
    expect((await person.get('/api/activity')).json.some((a: { who: string }) => a.who === 'Qwen3 local')).toBe(true);

    // Listed without the key itself; last use noted.
    const listed = (await person.get('/api/keys')).json;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: made.json.id, name: 'Qwen3 local', hint: made.json.key.slice(-4) });
    expect(listed[0].lastUsedAt).toBeGreaterThan(0);
    expect(JSON.stringify(listed)).not.toContain(made.json.key);
    // Stored only as a hash.
    expect(JSON.stringify(await app.store.list('access_keys', ''))).not.toContain(made.json.key);

    // Revoked: the very next request is refused.
    expect((await del(person, `/api/keys/${made.json.id}`)).status).toBe(200);
    expect((await person.get('/api/keys')).json).toEqual([]);
    await expect(assistant(app.base, made.json.key)).rejects.toThrow();
    expect((await del(person, `/api/keys/${made.json.id}`)).json.error.code).toBe('not_found');
  });

  it('with every permission, an app can propose, and the person still approves each change', async () => {
    const app = await startApp(); closers.push(() => app.close());
    const person = new Browser(app.base);
    await person.signUp();
    const tab = await openTab(person, 'ardupilot'); closers.push(() => tab.close());
    const { key } = (await person.post('/api/keys', { name: 'OpenRouter', scopes: ['observe', 'design', 'propose'], days: 7 })).json;
    const agent = await assistant(app.base, key); closers.push(() => agent.close());
    await agent.call('read', { ids: ['settings.load'] });
    const p = await agent.call('propose_change', { changes: [{ id: 'param.RTL_ALT', value: 2000 }] });
    expect(p.proposal).toBeTruthy();
    expect((await agent.call('wait', { proposal: p.proposal, seconds: 1 })).status).toBe('awaiting_approval');
    expect(tab.sim.params.get('RTL_ALT').value).toBe(1500);
  });

  it('never opens the browser API: a key cannot approve, make keys, or act as a session', async () => {
    const app = await startApp(); closers.push(() => app.close());
    const person = new Browser(app.base);
    await person.signUp();
    const { key } = (await person.post('/api/keys', { name: 'Agent', scopes: ['observe', 'propose'], days: 7 })).json;
    const bearer = { Authorization: `Bearer ${key}`, 'x-armable': '1', 'content-type': 'application/json' };
    for (const [method, path] of [['GET', '/api/keys'], ['POST', '/api/keys'], ['GET', '/api/docs'], ['PUT', '/api/mode'], ['POST', '/api/proposals/x/decision']])
      expect((await fetch(app.base + path, { method, headers: bearer, body: method === 'GET' ? undefined : JSON.stringify({ name: 'x', scopes: ['observe'], days: 7, mode: 'propose', approve: true }) })).status).toBe(401);
    expect((await fetch(`${app.base}/api/keys`, { headers: { cookie: `armable_session=${key}` } })).status).toBe(401);
  });

  it('refuses keys that are badly made, too many, or someone else\'s to revoke', async () => {
    const app = await startApp(); closers.push(() => app.close());
    const person = new Browser(app.base), stranger = new Browser(app.base);
    await person.signUp(); await stranger.signUp();
    for (const body of [{ name: '', scopes: ['observe'], days: 7 }, { name: 'A', scopes: [], days: 7 }, { name: 'A', scopes: ['observe', 'approve'], days: 7 }, { name: 'A', scopes: 'observe', days: 7 }, { name: 'A', scopes: ['observe'], days: 3650 }])
      expect((await person.post('/api/keys', body)).json.error.code).toBe('invalid');
    expect((await new Browser(app.base).post('/api/keys', { name: 'A', scopes: ['observe'], days: 7 })).status).toBe(401);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await person.post('/api/keys', { name: `Key ${i}`, scopes: ['observe'], days: 7 })).json.id);
    expect((await person.post('/api/keys', { name: 'One more', scopes: ['observe'], days: 7 })).json.error.message).toMatch(/Revoke one first/);
    expect((await del(stranger, `/api/keys/${ids[0]}`)).json.error.code).toBe('not_found');
    expect((await stranger.get('/api/keys')).json).toEqual([]);
    expect((await person.get('/api/keys')).json).toHaveLength(10);
  });
});

describe('access keys over time', () => {
  it('stop working when they expire, and drop off the list a week later', async () => {
    let now = Date.UTC(2026, 0, 1);
    const auth = new Auth(new MemoryStore(), () => now);
    const made = await auth.createKey('acct_a', 'Local model', ['observe'], 7);
    expect((await auth.verify(made.key)).extra).toEqual({ account: 'acct_a', clientName: 'Local model' });
    expect((await auth.verify(made.key)).expiresAt).toBe(Math.floor(made.expiresAt / 1000));
    now += 7 * 86400_000 + 1;
    await expect(auth.verify(made.key)).rejects.toThrow(/expired or revoked/);
    expect(await auth.keys('acct_a')).toHaveLength(1);
    now += 7 * 86400_000;
    expect(await auth.keys('acct_a')).toEqual([]);
  });
  it('go with the account, and with an email Google proves belongs to someone else', async () => {
    const store = new MemoryStore(), auth = new Auth(store);
    const account = await auth.signUp('owner@example.test', 'correct horse');
    const made = await auth.createKey(account.id, 'Agent', ['observe'], 30);
    await auth.google({ sub: 'g-owner', email: 'owner@example.test' });
    await expect(auth.verify(made.key)).rejects.toThrow();
    const other = await auth.signUp('other@example.test', 'correct horse');
    const second = await auth.createKey(other.id, 'Agent', ['observe'], 30);
    await auth.deleteAccount(other.id);
    await expect(auth.verify(second.key)).rejects.toThrow();
    expect(await store.list('access_keys', '')).toEqual([]);
  });
  it('keep a guest bench alive while an app uses its key', async () => {
    let now = Date.UTC(2026, 0, 1);
    const auth = new Auth(new MemoryStore(), () => now);
    const used = await auth.guest(), idle = await auth.guest();
    const key = await auth.createKey(used.id, 'Local model', ['observe'], 90);
    now += 25 * 86400_000;
    await auth.verify(key.key);
    now += 10 * 86400_000;
    expect(await auth.purgeGuests(30)).toEqual([idle.id]);
    now += 31 * 86400_000;
    expect(await auth.purgeGuests(30)).toEqual([used.id]);
    await expect(auth.verify(key.key)).rejects.toThrow();
  });
  it('refuses an unknown key with a hint to make a new one', async () => {
    const auth = new Auth(new MemoryStore());
    await expect(auth.verify('arm_not-a-real-key')).rejects.toThrow(/access key/);
    await expect(auth.verify('some-oauth-token')).rejects.toThrow(/access token/);
  });
});
