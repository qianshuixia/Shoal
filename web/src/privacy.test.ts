import { beforeEach, describe, expect, it } from 'vitest';
import {
  getPrivacyState,
  isProjectPrivate,
  looksLikeLocalPath,
  projectPrivacyAttr,
  setPrivacy,
  setPrivacyMode,
  shouldMaskProject,
  subscribePrivacy,
} from './privacy.ts';

describe('privacy state and project masking helpers', () => {
  beforeEach(() => {
    setPrivacy(false);
    setPrivacyMode('projects');
  });

  it('defaults to off + lightweight projects mode and updates snapshot reference only on change', () => {
    const s0 = getPrivacyState();
    expect(s0).toEqual({ on: false, mode: 'projects', full: false });

    let notifies = 0;
    const off = subscribePrivacy(() => { notifies++; });
    try {
      setPrivacy(false); // no-op
      expect(notifies).toBe(0);
      expect(getPrivacyState()).toBe(s0);

      setPrivacy(true);
      const s1 = getPrivacyState();
      expect(s1).toEqual({ on: true, mode: 'projects', full: false });
      expect(notifies).toBe(1);

      setPrivacyMode('full');
      const s2 = getPrivacyState();
      expect(s2).toEqual({ on: true, mode: 'full', full: true });
      expect(notifies).toBe(2);

      setPrivacy(false);
      const s3 = getPrivacyState();
      expect(s3).toEqual({ on: false, mode: 'full', full: false });
      expect(notifies).toBe(3);
    } finally {
      off();
    }
  });

  it('masks projects fail-closed by default and respects privacyPublic in lightweight mode only', () => {
    const privateProj = { privacyPublic: undefined };
    const publicProj = { privacyPublic: true };

    expect(isProjectPrivate(privateProj)).toBe(true);
    expect(isProjectPrivate(undefined)).toBe(true);
    expect(isProjectPrivate(publicProj)).toBe(false);

    expect(projectPrivacyAttr(privateProj)).toBe('project');
    expect(projectPrivacyAttr(undefined)).toBe('project');
    expect(projectPrivacyAttr(publicProj)).toBe('full');

    const off = { on: false, full: false };
    const light = { on: true, full: false };
    const full = { on: true, full: true };

    expect(shouldMaskProject(off, privateProj)).toBe(false);
    expect(shouldMaskProject(light, privateProj)).toBe(true);
    expect(shouldMaskProject(light, publicProj)).toBe(false);
    expect(shouldMaskProject(full, privateProj)).toBe(true);
    expect(shouldMaskProject(full, publicProj)).toBe(true);
  });

  it('detects local absolute paths without false-positiving relative filenames', () => {
    expect(looksLikeLocalPath('G:\\Workspace\\secret\\shot.png')).toBe(true);
    expect(looksLikeLocalPath('C:/Users/alice/img.png')).toBe(true);
    expect(looksLikeLocalPath('/Users/alice/secret/shot.png')).toBe(true);
    expect(looksLikeLocalPath('/home/dev/app/a.png')).toBe(true);
    expect(looksLikeLocalPath('file:///G:/secret/a.png')).toBe(true);
    expect(looksLikeLocalPath('zz_generated/final_shot.png')).toBe(false);
    expect(looksLikeLocalPath('final_shot.png')).toBe(false);
    expect(looksLikeLocalPath('图片预览')).toBe(false);
  });
});
