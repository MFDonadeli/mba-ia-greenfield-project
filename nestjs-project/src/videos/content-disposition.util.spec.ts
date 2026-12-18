import { buildContentDisposition } from './content-disposition.util';

describe('buildContentDisposition', () => {
  it('should use the same name in filename and filename* for an ASCII name', () => {
    expect(buildContentDisposition('clip.mp4')).toBe(
      `attachment; filename="clip.mp4"; filename*=UTF-8''clip.mp4`,
    );
  });

  it('should percent-encode an accented name in filename* and strip accents in the fallback', () => {
    expect(buildContentDisposition('Férias 2026.mp4')).toBe(
      `attachment; filename="Ferias 2026.mp4"; filename*=UTF-8''F%C3%A9rias%202026.mp4`,
    );
  });

  it('should escape quotes and backslashes in the fallback and encode them in filename*', () => {
    expect(buildContentDisposition('a"b\\c.mp4')).toBe(
      `attachment; filename="a\\"b\\\\c.mp4"; filename*=UTF-8''a%22b%5Cc.mp4`,
    );
  });

  it('should replace non-ASCII and control characters in the fallback so the header cannot be split', () => {
    const header = buildContentDisposition('视频\r\nX-Evil: 1.mp4');

    expect(header).not.toMatch(/[\r\n]/);
    expect(header).toContain('filename="____X-Evil: 1.mp4"');
    expect(header).toContain(
      `filename*=UTF-8''%E8%A7%86%E9%A2%91%0D%0AX-Evil%3A%201.mp4`,
    );
  });

  it('should encode the RFC 5987 reserved characters left by encodeURIComponent', () => {
    expect(buildContentDisposition("it's (final)*.mp4")).toContain(
      `filename*=UTF-8''it%27s%20%28final%29%2A.mp4`,
    );
  });
});
