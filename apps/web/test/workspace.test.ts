import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getActiveWorkspaceId,
  reconcileActiveWorkspace,
  setActiveWorkspaceId,
} from '../src/lib/workspace';

const A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

describe('active workspace', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps a stored workspace the user belongs to', () => {
    setActiveWorkspaceId(A);
    reconcileActiveWorkspace([B, A]);
    expect(getActiveWorkspaceId()).toBe(A);
  });

  it('forgets a workspace left behind by another account (it would 403 every request)', () => {
    setActiveWorkspaceId(A);
    reconcileActiveWorkspace([B]);
    expect(getActiveWorkspaceId()).toBeNull();
  });
});
