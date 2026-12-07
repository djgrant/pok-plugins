import { defineCommand } from '@pokit/core';
import type { Runner } from '@pokit/core';
import { z } from 'zod';
import { $ } from 'bun';
import type { PackageGroup, ReleaseOptions } from './types';
import {
  buildCommands,
  DEFAULT_INSTALL,
  groupSchema,
  normalizeGroups,
  prereleaseDistTag,
  publishedPackages,
  publishRegistry,
  readPackageName,
  readPackageVersion,
} from './internal';

/**
 * What `publish` shipped, returned once the registry serves every version.
 * `packages` is empty for a dry run. `post:publish` takes it as `input`; it is
 * undefined when `pok post:publish` is invoked directly.
 */
export const PublishResult = z.object({
  registry: z.string(),
  packages: z.array(z.object({ name: z.string(), version: z.string() })),
});
export type PublishResult = z.infer<typeof PublishResult>;

/**
 * `publish` command: install → build → `pnpm publish`, wrapped in a sequenced
 * activity group, then waits until the registry serves every published version
 * and returns them as {@link PublishResult}. Run after `pok version`; also
 * supports `--dry-run` inspection and `--verdaccio` for local testing.
 *
 * Without `--packages`, it publishes every group with a package whose version
 * isn't on the registry, one group at a time in config order, and does nothing
 * when every version is already there. Each group lands on the registry before
 * the next one builds, so a group can depend on a group listed before it.
 *
 * It lists the packages and versions it will publish and asks to confirm
 * before it builds anything or checks the npm login. `--yes` skips the
 * question.
 */
export function publishCommand(opts: ReleaseOptions) {
  const { groups, names } = normalizeGroups(opts.packages);
  const install = opts.install ?? DEFAULT_INSTALL;

  return defineCommand({
    label: 'Publish packages',
    output: PublishResult,
    format(data, reporter) {
      if (data.packages.length > 0) reporter.success(`Published to ${data.registry}`);
    },
    context: {
      dryRun: {
        from: 'flag',
        schema: z.boolean().default(false),
        description: 'Perform a dry run without actually publishing',
      },
      yes: {
        from: 'flag',
        schema: z.boolean().default(false),
        description: 'Publish without asking to confirm the list of packages',
      },
      verdaccio: {
        from: 'flag',
        schema: z.boolean().default(false),
        description: 'Publish to local Verdaccio (VERDACCIO_REGISTRY, default http://localhost:4873/) instead of npmjs',
      },
      packages: {
        from: 'flag',
        schema: groupSchema(names, false),
        description: `Package group to publish: ${names.join(', ')}. Default: every group with an unpublished version`,
      },
    },
    run: async (r, ctx) => {
      const c = ctx.context;
      const useVerdaccio = c.verdaccio;
      const registry = publishRegistry(opts, useVerdaccio);

      const selected = c.packages ? [c.packages] : names;
      for (const name of selected) {
        if (publishedPackages(groups[name]!).length === 0) {
          throw new Error(`publish: every package in the group \`${name}\` is \`publish: false\``);
        }
      }
      const plan = c.packages
        ? [{ name: c.packages, packages: manifests(groups[c.packages]!) }]
        : await unpublished(r, names, groups, registry);
      if (plan.length === 0) {
        r.reporter.info(`Every package version is already on ${registry}. Nothing to publish.`);
        return { registry, packages: [] };
      }

      const specs = plan.flatMap(({ packages }) => packages.map((p) => `  ${p.name}@${p.version}`));
      r.reporter.info(`${c.dryRun ? 'Dry run of publishing' : 'Publishing'} to ${registry}:\n${specs.join('\n')}`);
      if (!c.dryRun && !c.yes) {
        if (!process.stdin.isTTY) {
          throw new Error('publish: pass --yes to publish without a terminal to confirm in');
        }
        if (!(await r.prompter.confirm({ message: `Publish ${specs.length} packages?`, initialValue: false }))) {
          r.reporter.info('Nothing published.');
          return { registry, packages: [] };
        }
      }

      if (!c.dryRun) {
        const whoami = await $`npm whoami --registry ${registry}`.quiet().nothrow();
        if (whoami.exitCode !== 0) {
          throw new Error(`Not logged in to ${registry}. Run: npm login --registry ${registry}`);
        }
      }

      await r.group('Install', { layout: 'sequence' }, async (g) => {
        await g.activity('Install workspace dependencies', async () => {
          await r.exec(install);
        });
      });

      const shipped: PublishResult['packages'] = [];
      for (const { name, packages } of plan) {
        const group = groups[name]!;
        const filterArgs = packages.map((p) => `--filter "${p.name}"`).join(' ');
        // Prereleases must not become `latest`: tag them with their identifier.
        const distTag = prereleaseDistTag(group);
        const distTagFlag = distTag ? ` --tag ${distTag}` : '';
        const dryRunFlag = c.dryRun ? ' --dry-run' : '';
        const gitCheckFlag = c.dryRun || useVerdaccio ? ' --no-git-checks' : '';
        const title = name === 'default' ? `Publish to ${registry}` : `Publish ${group.label ?? name} to ${registry}`;

        await r.group(title, { layout: 'sequence' }, async (g) => {
          for (const command of buildCommands(group)) {
            await g.activity(`Build: ${command}`, async () => {
              await r.exec(command);
            });
          }
          await g.activity('Publish packages', async () => {
            // Interactive so npm can prompt for OTP / browser auth.
            await r.exec(
              `pnpm ${filterArgs} publish --access public --registry ${registry}${distTagFlag}${dryRunFlag}${gitCheckFlag}`,
              { interactive: !c.dryRun },
            );
          });
        });

        if (!c.dryRun) {
          await waitForRegistry(r, packages, registry);
          shipped.push(...packages);
        }
      }

      if (c.dryRun) {
        r.reporter.info('Dry run complete. No packages were published.');
      }
      return { registry, packages: shipped };
    },
  });
}

/** Names and versions of the group's published packages, read from their manifests. */
function manifests(group: PackageGroup): PublishResult['packages'] {
  return publishedPackages(group).map((p) => ({
    name: readPackageName(p.file),
    version: readPackageVersion(p.file),
  }));
}

/**
 * Finds the groups, in config order, that have packages whose version isn't on
 * the registry, with just those packages.
 */
async function unpublished(
  r: Runner,
  names: string[],
  groups: Record<string, PackageGroup>,
  registry: string,
): Promise<{ name: string; packages: PublishResult['packages'] }[]> {
  const all = names.map((name) => ({ name, packages: manifests(groups[name]!) }));
  const plan: { name: string; packages: PublishResult['packages'] }[] = [];
  await r.group(`Find versions missing from ${registry}`, { layout: 'sequence' }, async (g) => {
    await g.activity(`Check ${all.reduce((n, { packages }) => n + packages.length, 0)} packages`, async () => {
      const checked = await Promise.all(
        all.map(async ({ name, packages }) => {
          const landed = await Promise.all(packages.map((p) => isPublished(p, registry)));
          return { name, packages: packages.filter((_, i) => !landed[i]) };
        }),
      );
      plan.push(...checked.filter((group) => group.packages.length > 0));
    });
  });
  return plan;
}

/** npm is eventually consistent: a version can 404 for a while after publish. */
async function waitForRegistry(r: Runner, pkgs: PublishResult['packages'], registry: string) {
  await r.group('Wait for published versions to land on the registry', { layout: 'sequence' }, async (g) => {
    await g.activity(pkgs.map((p) => `${p.name}@${p.version}`).join(', '), async () => {
      const deadline = Date.now() + 10 * 60_000;
      let pending = pkgs;
      while (pending.length > 0) {
        const landed = await Promise.all(pending.map((p) => isPublished(p, registry)));
        pending = pending.filter((_, i) => !landed[i]);
        if (pending.length === 0) break;
        if (Date.now() > deadline) {
          const specs = pending.map((p) => `${p.name}@${p.version}`).join(', ');
          throw new Error(`Timed out waiting for ${specs} on ${registry}`);
        }
        await Bun.sleep(5000);
      }
    });
  });
}

async function isPublished(pkg: PublishResult['packages'][number], registry: string) {
  // The packument (`/<name>`, what `npm view` reads) sits behind a CDN with a
  // 5-minute max-age, so a copy cached before the publish keeps reporting the
  // version as missing. The per-version document with a unique query string
  // bypasses that cache.
  const base = registry.replace(/\/+$/, '');
  const url = `${base}/${pkg.name.replace('/', '%2f')}/${pkg.version}?t=${Date.now()}`;
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (res.ok) return true;
    if (res.status === 404) return false;
  } catch {}
  // Non-404 failures (e.g. 401 from a private registry) need npm's .npmrc auth.
  const res = await $`npm view ${pkg.name}@${pkg.version} version --prefer-online --registry ${registry}`
    .quiet()
    .nothrow();
  return res.exitCode === 0 && res.stdout.toString().trim() !== '';
}
