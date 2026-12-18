import { describe, expect, it } from 'vitest';
import { readBrainRuntimeConfig } from '../src/brain/config.js';

describe('readBrainRuntimeConfig', () => {
  it('fails closed when connected mode has no endpoint or credential', () => {
    expect(() => readBrainRuntimeConfig({})).toThrow(/requires both BRAIN_API_URL and BRAIN_API_KEY/);
  });

  it('fails closed when only the endpoint is configured', () => {
    expect(() => readBrainRuntimeConfig({ BRAIN_API_URL: 'https://brain.example' }))
      .toThrow(/requires both BRAIN_API_URL and BRAIN_API_KEY/);
  });

  it('fails closed when only the API key is configured', () => {
    expect(() => readBrainRuntimeConfig({ BRAIN_API_KEY: 'secret' }))
      .toThrow(/requires both BRAIN_API_URL and BRAIN_API_KEY/);
  });

  it('allows explicit disconnected mode only with no connection credentials', () => {
    expect(readBrainRuntimeConfig({ BRAIN_MODE: 'disconnected' }))
      .toEqual({ mode: 'disconnected' });
  });

  it('rejects credentials silently left behind in disconnected mode', () => {
    expect(() => readBrainRuntimeConfig({
      BRAIN_MODE: 'disconnected',
      BRAIN_API_URL: 'https://brain.example',
      BRAIN_API_KEY: 'secret',
    })).toThrow(/requires BRAIN_API_URL and BRAIN_API_KEY to be unset/);
  });

  it('accepts a fully configured connected mode and normalizes the URL', () => {
    expect(readBrainRuntimeConfig({
      BRAIN_MODE: 'connected',
      BRAIN_API_URL: 'https://brain.example/',
      BRAIN_API_KEY: 'secret',
      BRAIN_TIMEOUT_MS: '15000',
    })).toEqual({
      mode: 'connected',
      baseUrl: 'https://brain.example',
      apiKey: 'secret',
      timeoutMs: 15000,
    });
  });

  it('rejects invalid mode values', () => {
    expect(() => readBrainRuntimeConfig({
      BRAIN_MODE: 'automatic',
      BRAIN_API_URL: 'https://brain.example',
      BRAIN_API_KEY: 'secret',
    })).toThrow(/BRAIN_MODE must be either/);
  });

  it('rejects embedded URL credentials and fragments', () => {
    expect(() => readBrainRuntimeConfig({
      BRAIN_API_URL: 'https://user:pass@brain.example',
      BRAIN_API_KEY: 'secret',
    })).toThrow(/without embedded credentials or a fragment/);
    expect(() => readBrainRuntimeConfig({
      BRAIN_API_URL: 'https://brain.example/#fragment',
      BRAIN_API_KEY: 'secret',
    })).toThrow(/without embedded credentials or a fragment/);
  });

  it('bounds the configured timeout', () => {
    expect(() => readBrainRuntimeConfig({
      BRAIN_API_URL: 'https://brain.example',
      BRAIN_API_KEY: 'secret',
      BRAIN_TIMEOUT_MS: '0',
    })).toThrow(/between 1 and 120000/);
  });
});
