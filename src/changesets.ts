import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { defineCommand } from '@pokit/core';
import { z } from 'zod';
import type { PackageGroup, ReleaseOptions } from './types';
import {
  DEFAULT_COMMIT,
  DEFAULT_TAG,
  normalizeGroups,
  publishedPackages,
  readPackageVersion,
  writePackageVersion,
} from './internal';

/** `changeset` command: record a pending change for the next release. */
export function changesetCommand() {
  return defineCommand({
    label: 'Describe a change for the next release',
    run: async (r) => {
      await r.exec('pnpm exec changeset', { interactive: true });
    },
  });
}

/**
 * Changesets-backed `version` command: `changeset version` consumes the pending
 * changesets (bumping manifests and writing changelogs — lockstep comes from
 * `fixed` groups in .changeset/config.json, not from this config), then the
 * command refreshes the lockfile, commits, tags each release group whose
 * version moved, and pushes. Groups here only decide tag/commit templates and
 * what `publish` ships; the bump itself is workspace-wide. The exception is a
 * group's `publish: false` manifests, which changesets doesn't version: they
 * take the version of the group's first published package.
 */
export function changesetsVersionCommand(opts: ReleaseOptions) {
  const { groups } = normalizeGroups(opts.packages);

  return defineCommand({
    label: 'Apply changesets and bump versions',
    context: {
      skipPush: {
        from: 'flag',
        schema: z.boolean().optional(),
        description: 'Skip pushing the commit and tags to remote',
      },
    },
    run: async (r, ctx) => {
      const c = ctx.context;
      const before = new Map(
        Object.entries(groups).map(([name, g]) => [
          name,
          groupVersion(g),
        ]),
      );

      const dirtyBefore = new Set(changedReleaseFiles(r.cwd));
      await r.exec('pnpm exec changeset version');
      // Not --frozen-lockfile: the point is to stamp the bumped workspace
      // versions into the lockfile.
      await r.exec('pnpm install');

      const released = Object.entries(groups).filter(
        ([name, g]) => groupVersion(g) !== before.get(name),
      );
      if (released.length === 0) {
        throw new Error('changeset version bumped nothing — are there pending changesets?');
      }

      for (const [, g] of released) {
        for (const pkg of g.packages) {
          if (pkg.publish === false) writePackageVersion(pkg.file, groupVersion(g));
        }
      }

      const tags = released.map(([, g]) =>
        (g.tag ?? DEFAULT_TAG).replaceAll('%s', groupVersion(g)),
      );
      const message =
        released.length === 1
          ? (released[0]![1].commit ?? DEFAULT_COMMIT).replaceAll(
              '%s',
              groupVersion(released[0]![1]),
            )
          : `release: ${tags.join(', ')}`;

      // Only the files this flow owns — an otherwise-dirty worktree stays out
      // of the release commit.
      const paths = new Set<string>(['.changeset', 'pnpm-lock.yaml']);
      for (const group of Object.values(groups)) {
        for (const pkg of group.packages) {
          paths.add(pkg.file);
          paths.add(join(dirname(pkg.file), 'CHANGELOG.md'));
        }
      }
      const addArgs = [...paths].filter((p) => existsSync(p)).join(' ');

      // The commit holds only the files above, so a package that changesets
      // bumps outside the configured groups would be left out of it, and
      // publish would then refuse to run on the dirty worktree.
      const cwd = realpathSync(r.cwd);
      const owned = new Set([...paths].map((p) => resolve(cwd, p)));
      const stray = changedReleaseFiles(r.cwd).filter(
        (file) => !dirtyBefore.has(file) && !owned.has(file),
      );
      if (stray.length > 0) {
        throw new Error(
          [
            'changeset version changed files of packages that are not in any release group:',
            ...stray.map((file) => `  ${relative(cwd, file)}`),
            'Add each package to a group, or make changesets skip it (`ignore`, or',
            '`"privatePackages": { "version": false, "tag": false }` for private packages).',
            'Nothing was committed: revert the changes from `changeset version` and run again.',
          ].join('\n'),
        );
      }

      await r.exec(`git add ${addArgs}`);
      await r.exec(`git commit -m "${message}"`);
      for (const tag of tags) {
        await r.exec(`git tag ${tag}`);
      }
      if (!c.skipPush) {
        await r.exec(`git push origin HEAD ${tags.join(' ')}`);
      }
      r.reporter.success(`Released ${tags.join(', ')}`);
    },
  });
}

/** Version of the group's first published package, which the group is tagged with. */
function groupVersion(group: PackageGroup): string {
  const lead = publishedPackages(group)[0] ?? group.packages[0]!;
  return readPackageVersion(lead.file);
}

/**
 * Returns the absolute paths of the changed or untracked `package.json` and
 * `CHANGELOG.md` files in the git worktree that contains `cwd`.
 */
function changedReleaseFiles(cwd: string): string[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const root = git(['rev-parse', '--show-toplevel']).trim();
  const entries = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0');
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    // A rename or copy is followed by an extra entry that holds the original path.
    if (entry[0] === 'R' || entry[0] === 'C') i++;
    const path = entry.slice(3);
    if (['package.json', 'CHANGELOG.md'].includes(basename(path))) {
      files.push(join(root, path));
    }
  }
  return files;
}
