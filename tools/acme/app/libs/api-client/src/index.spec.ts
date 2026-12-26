import { describe, expect, it } from 'vitest';
import { fetchStatus, okStatus } from './index';

describe('@acme/api-client', () => {
  it('reads the status route', async () => {
    const asked: string[] = [];
    const status = await fetchStatus('http://api.test', async (url) => {
      asked.push(url);
      return { ok: true, status: 200, json: async () => okStatus('api') };
    });
    expect(asked).toEqual(['http://api.test/api/status']);
    expect(status).toEqual({ service: 'api', status: 'ok' });
  });

  it("says so when the API doesn't answer properly", async () => {
    const failing = async () => ({
      ok: false,
      status: 503,
      json: async () => null,
    });
    await expect(fetchStatus('http://api.test', failing)).rejects.toThrow(
      '503',
    );
  });
});
