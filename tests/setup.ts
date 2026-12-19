// Test-only service credential. Production startup still requires a real secret.
process.env.BRAIN_API_KEY ??= 'test-only-brain-api-key';
