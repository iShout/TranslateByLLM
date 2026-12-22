import { describe, expect, it } from 'vitest';
import { getModelEndpoint, getModelHostPermission } from './providers';

describe('model endpoint permissions', () => {
  it('allows HTTPS and HTTP loopback using host-scoped permissions', () => {
    for (const [baseUrl, permission] of [
      ['https://example.com/v1', 'https://example.com/*'],
      ['http://localhost:11434/v1', 'http://localhost/*'],
      ['http://127.0.0.1:8080/v1', 'http://127.0.0.1/*'],
      ['http://[::1]:8080/v1', 'http://[::1]/*'],
    ]) {
      expect(getModelHostPermission({ provider: 'openai-compatible', baseUrl })).toBe(permission);
    }
    expect(getModelHostPermission({ provider: 'openai' })).toBe('https://api.openai.com/*');
  });

  it('rejects unencrypted remote endpoints and unsafe URL components before requesting permissions', () => {
    for (const baseUrl of [
      'http://example.com/v1',
      'http://localhost.example.com/v1',
      'http://192.168.1.10/v1',
      'https://user:secret@example.com/v1',
      'https://example.com/v1?key=secret',
      'https://example.com/v1#fragment',
      'ftp://example.com/v1',
    ]) {
      const model = { provider: 'openai-compatible', baseUrl };
      expect(getModelEndpoint(model)).toBeNull();
      expect(getModelHostPermission(model)).toBeNull();
    }
  });
});
