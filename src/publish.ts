import { defineCommand } from '@pokit/core';
import type { Reporter, Runner } from '@pokit/core';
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
  readRuntimeDependencies,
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
 * isn't on the registry, and does nothing when every version is already there.
 * A group that depends on another group being published (through the
 * `dependencies`, `peerDependencies` or `optionalDependencies` of its
 * manifests) builds only once that group's versions are on the registry.
 * Groups that don't depend on each other build, publish and wait for the
 * registry at the same time. The `pnpm publish` steps run one at a time, since
 * each can ask for a one-time password. When a group fails, the groups that
 * depend on it are skipped, the others still publish, and the command fails
 * with a list of what didn't publish.
 *
 * `check`, when the options set it, runs once after the install and before
 * any build.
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

      const dependencies = groupDependencies(plan, groups);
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
        if (opts.check) {
          const check = opts.check;
          await g.activity(`Check: ${check}`, async () => {
            await r.exec(check);
          });
        }
      });

      const shipped: PublishResult['packages'] = [];
      // `pnpm publish` runs interactively so that npm can ask for a one-time
      // password, and two prompts can't share the terminal.
      const serial = serialQueue();
      const released = new Map<string, Promise<void>>();

      // Each group builds as soon as every group it depends on has landed on
      // the registry, so groups that don't depend on each other build, publish
      // and wait for the registry at the same time.
      const release = (name: string, g: Reporter): Promise<void> => {
        const existing = released.get(name);
        if (existing) return existing;
        const { packages } = plan.find((p) => p.name === name)!;
        const group = groups[name]!;
        const filterArgs = packages.map((p) => `--filter "${p.name}"`).join(' ');
        // Prereleases must not become `latest`: tag them with their identifier.
        const distTag = prereleaseDistTag(group);
        const distTagFlag = distTag ? ` --tag ${distTag}` : '';
        const dryRunFlag = c.dryRun ? ' --dry-run' : '';
        const gitCheckFlag = c.dryRun || useVerdaccio ? ' --no-git-checks' : '';
        const title = name === 'default' ? `Publish to ${registry}` : `Publish ${group.label ?? name}`;
        const needs = dependencies.get(name)!;

        const promise = (async () => {
          const results = await Promise.allSettled(needs.map((dep) => release(dep, g)));
          const failed = needs.filter((_, i) => results[i]!.status === 'rejected');
          if (failed.length > 0) throw new SkippedError(name, failed);

          await g.activity(title, async (s) => {
            for (const command of buildCommands(group)) {
              await s.activity(`Build: ${command}`, async () => {
                await r.exec(command);
              });
            }
            await serial(() =>
              s.activity('Publish packages', async () => {
                await r.exec(
                  `pnpm ${filterArgs} publish --access public --registry ${registry}${distTagFlag}${dryRunFlag}${gitCheckFlag}`,
                  { interactive: !c.dryRun },
                );
              }),
            );
            if (!c.dryRun) {
              await s.activity('Wait for the registry to serve the published versions', async () => {
                await waitForRegistry(packages, registry);
              });
              shipped.push(...packages);
            }
          });
        })();
        released.set(name, promise);
        return promise;
      };

      const results = await r.group(`Publish to ${registry}`, { layout: 'parallel' }, (g) =>
        Promise.allSettled(plan.map(({ name }) => release(name, g))),
      );
      const failures = plan.flatMap(({ name }, i) => {
        const result = results[i]!;
        if (result.status === 'fulfilled') return [];
        const reason = result.reason;
        return [reason instanceof SkippedError ? reason.message : `${name}: ${reason instanceof Error ? reason.message : String(reason)}`];
      });
      if (failures.length > 0) {
        const specs = shipped.map((p) => `${p.name}@${p.version}`);
        throw new Error(
          `publish: ${failures.length} of ${plan.length} groups weren't published:\n${failures.map((f) => `  ${f}`).join('\n')}` +
            (specs.length > 0 ? `\nPublished: ${specs.join(', ')}` : ''),
        );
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
async function waitForRegistry(pkgs: PublishResult['packages'], registry: string) {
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
}

/**
 * Gives, for each group in the plan, the other groups in the plan that its
 * published manifests depend on. Groups outside the plan are already on the
 * registry, so nothing waits for them. Throws when the groups depend on each
 * other in a cycle, since no order could publish them.
 */
function groupDependencies(
  plan: { name: string; packages: PublishResult['packages'] }[],
  groups: Record<string, PackageGroup>,
): Map<string, string[]> {
  const owner = new Map<string, string>();
  for (const { name, packages } of plan) {
    for (const p of packages) owner.set(p.name, name);
  }
  const dependencies = new Map<string, string[]>();
  for (const { name } of plan) {
    const needs = new Set<string>();
    for (const pkg of publishedPackages(groups[name]!)) {
      for (const dep of readRuntimeDependencies(pkg.file)) {
        const group = owner.get(dep);
        if (group !== undefined && group !== name) needs.add(group);
      }
    }
    dependencies.set(name, [...needs]);
  }

  const done = new Set<string>();
  const visit = (name: string, path: string[]) => {
    if (done.has(name)) return;
    if (path.includes(name)) {
      throw new Error(`publish: the groups depend on each other in a cycle: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}`);
    }
    for (const dep of dependencies.get(name)!) visit(dep, [...path, name]);
    done.add(name);
  };
  for (const name of dependencies.keys()) visit(name, []);
  return dependencies;
}

/** Gives a function that runs the functions passed to it one at a time, in the order they're passed. */
function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  };
}

/** A group not published because a group it depends on failed. */
class SkippedError extends Error {
  constructor(name: string, failed: string[]) {
    super(`${name}: skipped, since it depends on ${failed.join(', ')}, which didn't publish`);
  }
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
