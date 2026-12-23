import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
    computeStableVersion,
    computePreReleaseVersion,
    runCli,
} = require('../../scripts/compute-version.cjs') as {
    runCli: (argv: string[]) => void;
    computeStableVersion: (options?: { tags?: string[] }) => string;
    computePreReleaseVersion: (options: {
        preReleaseId?: string;
        afterPublished?: boolean;
        tags?: string[];
    }) => string;
};

describe('compute-version script', () => {
    it('computes a beta from remote tag names without fetching history', () => {
        const remote = vi.spyOn(require('node:child_process'), 'execFileSync').mockReturnValue(
            'aabb\trefs/tags/v2026.12.0\r\nccdd\trefs/tags/v2026.12.1-beta.7\r\n',
        );
        const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        runCli(['--pre-release', '--after-published', '--remote-tags']);
        expect(remote).toHaveBeenCalledWith('git', ['ls-remote', '--refs', '--tags', 'origin', 'v*'], expect.anything());
        expect(output).toHaveBeenCalledWith('2026.12.1-beta.8');
    });

    it('never falls back to incomplete local tags when remote version tags are unavailable', () => {
        const git = require('node:child_process');
        const local = vi.spyOn(git, 'execSync').mockReturnValue('v2026.12.0');
        vi.spyOn(git, 'execFileSync')
            .mockReturnValueOnce('abcd\trefs/tags/vendor-assets\n')
            .mockImplementationOnce(() => { throw new Error('remote unavailable'); });
        expect(() => runCli(['--remote-tags'])).toThrow('No release version tags found');
        expect(() => runCli(['--remote-tags'])).toThrow('remote unavailable');
        expect(local).not.toHaveBeenCalled();
    });

    it('publishes a beta newer than the native preview and continues that beta sequence', () => {
        const tags = ['v2026.11.0', 'v2026.11.1-preview.1'];
        const beta = computePreReleaseVersion({tags, afterPublished: true});
        expect(beta).toBe('2026.11.2-beta.1');
        expect(computePreReleaseVersion({tags: [...tags, 'v' + beta], afterPublished: true})).toBe('2026.11.2-beta.2');
    });
    it('increments the patch segment from the latest stable release tag', () => {
        expect(computeStableVersion({ tags: ['v2026.3.22.2', 'v2026.3.23', 'v2026.3.23-beta.2'] })).toBe(
            '2026.3.24',
        );
    });

    it('starts beta prereleases from the next patch after the latest stable release', () => {
        expect(
            computePreReleaseVersion({
                preReleaseId: 'beta',
                tags: ['v2026.3.22.2', 'v2026.3.22-beta.2', 'v2026.3.23'],
            }),
        ).toBe('2026.3.24-beta.1');
    });

    it('increments beta prereleases that already exist for the next patch version', () => {
        expect(
            computePreReleaseVersion({
                preReleaseId: 'beta',
                tags: ['v2026.3.22.2', 'v2026.3.22.3-beta.1', 'v2026.3.22.3-beta.4', 'v2026.3.22.3-rc.1'],
            }),
        ).toBe('2026.3.22.3-beta.5');
    });

    it('keeps pre-release counters isolated per preid', () => {
        expect(
            computePreReleaseVersion({
                preReleaseId: 'rc',
                tags: ['v2026.3.22.2', 'v2026.3.22.3-beta.1', 'v2026.3.22.3-rc.2'],
            }),
        ).toBe('2026.3.22.3-rc.3');
    });
});
