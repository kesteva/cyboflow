import { describe, it, expect } from 'vitest';
import { PERSISTENT_AGENTS_ERROR_CODES } from '../../../../../shared/types/persistentAgents';
import { failureCopy } from '../agentsVocabulary';

describe('failureCopy', () => {
  it('gives every persistentAgents error code user-facing copy, with or without a server message', () => {
    expect(PERSISTENT_AGENTS_ERROR_CODES.length).toBeGreaterThan(10);
    for (const error of PERSISTENT_AGENTS_ERROR_CODES) {
      expect(failureCopy({ error, message: '' }).copy.trim(), error).not.toBe('');
      expect(failureCopy({ error, message: 'from the server' }).copy.trim(), error).not.toBe('');
    }
  });

  it('words the thread codes specifically, not with the generic fallback', () => {
    expect(failureCopy({ error: 'thread_deleted', message: '' }).copy).toBe('This thread was deleted.');
    expect(failureCopy({ error: 'thread_not_writable', message: '' }).copy).toBe("This thread can't take messages now.");
  });
});
