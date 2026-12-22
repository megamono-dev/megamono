import { describe, expect, it } from 'vitest';
import { statusText } from './index';

describe('@acme/ui', () => {
  it('names the service and its status', () => {
    expect(statusText({ service: 'api', status: 'ok' })).toBe('api: ok');
  });
});
