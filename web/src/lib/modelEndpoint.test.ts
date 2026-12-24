import { describe, expect, it } from 'vitest';
import { modelServerEndpoint } from './modelEndpoint';

describe('the benchmark endpoint on a serving node', () => {
  it('uses the exact numeric host and port, falling back to loopback only when omitted', () => {
    expect(modelServerEndpoint({ port: 8132 })).toBe('http://127.0.0.1:8132');
    expect(modelServerEndpoint({ port: 8132, connect_host: '192.168.1.5' })).toBe('http://192.168.1.5:8132');
    expect(modelServerEndpoint({ port: 8132, connect_host: '::1' })).toBe('http://[::1]:8132');
    expect(modelServerEndpoint({ port: 8132, connect_host: 'fd00::5' })).toBe('http://[fd00::5]:8132');
  });

  it('rejects malformed, unavailable or unsupported hosts and ports', () => {
    for (const connect_host of [
      null, '', '8.8.8.8', 'example.org', 'localhost', 'fe80::1', '127.0.0.1:22',
      'fd00::5]/path', '127.0.0.1@127.0.0.1', '0177.0.0.1',
    ]) {
      expect(modelServerEndpoint({ port: 8000, connect_host })).toBeNull();
    }
    for (const port of [-2, 0, 22, 2375, 2376, 9700, 9750, 65536, 1.1, Infinity]) {
      expect(modelServerEndpoint({ port })).toBeNull();
    }
  });
});
