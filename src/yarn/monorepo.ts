import * as pathPosix from 'node:path/posix';
import { JsonFile, Project, javascript, typescript, github, DependencyType, JsonPatch } from 'projen';
import { Constraints } from './constraints';
import { MonorepoOptions } from './monorepo-options';
import { MonorepoRelease } from './monorepo-release';
import { Nx } from './nx';
import { TypeScriptWorkspace } from './typescript-workspace';
import { CheckGhaExpressions } from '../check-gha-expressions';

const MONOREPO_SYM = Symbol.for('cdklabs-projen-project-types.yarn.Monorepo');

/**
 * A monorepo using yarn workspaces.
 */
export class Monorepo extends typescript.TypeScriptProject {
  public static isMonorepo(x: Project): x is Monorepo {
    return Boolean(x && typeof x === 'object' && MONOREPO_SYM in x);
  }

  /**
   * The Monorepo Release component
   */
  public readonly monorepoRelease?: MonorepoRelease;

  /**
   * The URL where the actual code for the package lives.
   */
  public readonly repositoryUrl?: string;

  private postInstallDependencies = new Array<() => string[]>();

  constructor(public readonly settings: MonorepoOptions) {
    super({
      ...settings,
      packageManager: settings.yarnBerry ? javascript.NodePackageManager.YARN_BERRY : javascript.NodePackageManager.YARN_CLASSIC,
      yarnBerryOptions: settings.yarnBerry ? {
        ...settings.yarnBerryOptions,
        yarnRcOptions: {
          nodeLinker: javascript.YarnNodeLinker.NODE_MODULES,
          ...settings.yarnBerryOptions?.yarnRcOptions,
        },
      } : undefined,
      sampleCode: false,
      jest: false,
      eslint: false,
      release: false,
      // The monorepo root is not a real compilation unit; its single tsconfig
      // only exists to type-check the projenrc files and hold project
      // references to the workspaces. A separate dev tsconfig is not just
      // redundant, it actively resolves to `test/tsconfig.json` in projen and
      // would pollute that file. Disabling it makes `tsconfigDev` alias
      // `tsconfig`, consolidating everything onto the root `tsconfig.json`.
      disableTsconfigDev: true,
    });

    if (settings.checkGhaExpressions ?? true) {
      new CheckGhaExpressions(this);
    }

    Object.defineProperty(this, MONOREPO_SYM, { value: true });

    this.repositoryUrl = settings.repository;
    const buildWithNx = Boolean(settings.nx && settings.buildWithNx);

    // Yarn Berry dependenciesMeta for buildable packages
    if (settings.buildablePackages?.length) {
      this.package.addField('dependenciesMeta', Object.fromEntries(
        settings.buildablePackages.map((pkg) => [pkg, { built: true }]),
      ));
    }

    /**
     * Prettier formatting
     */
    if (settings.prettier) {
      this.addDevDeps('eslint-config-prettier', 'eslint-plugin-prettier');
      new JsonFile(this, '.eslintrc.json', {
        allowComments: true,
        obj: {
          plugins: ['@typescript-eslint', 'prettier'],
          parser: '@typescript-eslint/parser',
          parserOptions: {
            ecmaVersion: 2018,
            sourceType: 'module',
            project: `./${(this.tsconfigDev ?? this.tsconfig)?.fileName ?? 'tsconfig.json'}`,
          },
          ignorePatterns: ['!.projenrc.ts'],
          extends: ['plugin:prettier/recommended'],
        },
      });
      this.tasks.addTask('fmt', {
        exec: 'eslint --ext .ts --fix --no-error-on-unmatched-pattern projenrc .projenrc.ts',
        // ESLint 9 only reads .eslintrc.* files when this is explicitly disabled, same as
        // the `eslint` task projen's `Eslint` component generates for the workspaces.
        env: { ESLINT_USE_FLAT_CONFIG: 'false' },
      });

      this.vscode?.extensions.addRecommendations('esbenp.prettier-vscode', 'dbaeumer.vscode-eslint');
      this.vscode?.settings.addSetting('editor.defaultFormatter', 'esbenp.prettier-vscode');
      this.vscode?.settings.addSetting('eslint.format.enable', true);
      this.vscode?.settings.addSettings({ 'editor.defaultFormatter': 'dbaeumer.vscode-eslint' }, [
        'javascript',
        'typescript',
      ]);
    }

    /**
     * Create a VSCode Workspace
     */
    if (settings.vscodeWorkspace) {
      const workspaceFile = `${this.name}.code-workspace`;
      new JsonFile(this, workspaceFile, {
        allowComments: true,
        obj: () => ({
          folders: () => {
            const folders: Array<{
              path: string;
              name?: string;
            }> = this.subprojects
              .sort((p1, p2) => p1.name.localeCompare(p2.name))
              .map((p) => ({ path: p.workspaceDirectory }));

            if (settings.vscodeWorkspaceOptions?.includeRootWorkspace) {
              folders.unshift({ path: '.', name: settings.vscodeWorkspaceOptions?.rootWorkspaceName ?? '<root>' });
            }

            return folders;
          },
          settings: () => {
            const vscodeSettings = (getObjFromFile(this, '.vscode/settings.json') ?? {}) as any;
            if (settings.vscodeWorkspaceOptions?.includeRootWorkspace && this.subprojects.length) {
              vscodeSettings['files.exclude'] = this.subprojects.reduce((excludes, p) => {
                return {
                  ...excludes,
                  [p.workspaceDirectory.split(pathPosix.sep)[0]]: true,
                };
              }, vscodeSettings['files.exclude'] ?? {});
            }
            return vscodeSettings;
          },
          extensions: () => getObjFromFile(this, '.vscode/extensions.json'),
        }),
      });
    }

    /**
     * Tasks
     */
    // build task
    this.tasks.removeTask('build');
    const fmtTask = this.tasks.tryFind('fmt');
    const buildTask = this.tasks.addTask('build');
    if (this.defaultTask) {
      buildTask.spawn(this.defaultTask);
    }
    if (fmtTask) {
      buildTask.spawn(fmtTask);
    }
    const wsRun = settings.yarnBerry ? 'yarn workspaces foreach --all --exclude . --topological-dev run' : 'yarn workspaces run';

    if (buildWithNx) {
      buildTask.exec('nx run-many -t build');
      this.github?.tryFindWorkflow('build')?.file?.patch(
        JsonPatch.add('/jobs/build/env/NX_SKIP_NX_CACHE', 'true'),
      );
    } else {
      buildTask.exec(`${wsRun} build`);
    }

    // Run in all workspaces tasks
    this.tasks.tryFind('compile')?.reset(`${wsRun} compile`);
    this.tasks.tryFind('package')?.reset(`${wsRun} package`);
    this.tasks.tryFind('test')?.reset(`${wsRun} test`);
    this.addTask('run', {
      exec: wsRun,
      receiveArgs: true,
    });

    // Upgrade all packages
    const cooldown = settings.depsUpgradeOptions?.cooldown ?? (settings.yarnBerry ? 3 : undefined);
    const upgradeEnv = { ...this.upgradeWorkflow?.upgradeTask.envVars || {} };
    if (cooldown && settings.yarnBerry) {
      upgradeEnv.YARN_NPM_MINIMAL_AGE_GATE = String(cooldown * 24 * 60);
    }
    this.tasks.removeTask('upgrade');
    this.tasks.addTask('upgrade', {
      env: upgradeEnv,
      description: 'Upgrade dependencies in all workspaces',
      steps: [
        // It is not safe anymore to have 'npm-check-updates' in a Yarn 1 dependency tree, so run it in a separate tree.
        { exec: `${settings.yarnBerry ? 'yarn dlx' : 'npx'} npm-check-updates@20 --dep=dev,optional,peer,prod,bundle --upgrade --target=minor${cooldown ? ` --cooldown=${cooldown}` : ''}` },
        { exec: `${wsRun} check-for-updates` },
        { exec: settings.yarnBerry ? 'yarn install' : 'yarn install --check-files' },
        { exec: settings.yarnBerry ? 'yarn up' : 'yarn upgrade' },
        { spawn: 'default' },
        { spawn: 'post-upgrade' },
      ],
    });

    // Clean up tasks not required at top-level
    this.tasks.removeTask('eject');
    this.tasks.removeTask('watch');
    this.tasks.removeTask('pre-compile');
    this.tasks.removeTask('post-compile');

    // Nx
    if (settings.nx) {
      new Nx(this, {
        defaultBase: settings.defaultReleaseBranch,
      });
    }

    // Yarn Constraints
    const consistentVersions = [...(settings.consistentVersions ?? [])];
    if (settings.nx) {
      consistentVersions.push('nx');
    }
    if (settings.yarnBerry && consistentVersions.length) {
      new Constraints(this, { consistentVersions });
    }

    // Release Workflow
    if (settings.release) {
      this.monorepoRelease = new MonorepoRelease(this, {
        workflowRunsOn: settings.workflowRunsOn,
        buildWithNx,
        yarnBerry: settings.yarnBerry,
        ...settings.releaseOptions,
      });
    }
  }

  public override get subprojects(): TypeScriptWorkspace[] {
    return super.subprojects as TypeScriptWorkspace[];
  }

  public synth() {
    this.finalEscapeHatches();
    super.synth();
  }

  /**
   * Allows a sub project to request installation of dependency at the Monorepo root
   * They must provide a function that is executed after dependencies have been installed
   * If this function returns true, the install command is run for a second time after all sub project requests have run.
   * This is used to resolve dependency versions from `*` to a concrete version constraint.
   */
  public requestInstallDependencies(resolver: IDependencyResolver) {
    this.postInstallDependencies.push(resolver.resolveDepsAndWritePackageJson);
  }

  /**
   * Code that needs to run just before synth, but after all other code
   */
  private finalEscapeHatches() {
    // Get the ObjectFile
    this.package.addField('private', true);
    this.package.addField('workspaces', {
      packages: this.subprojects.map((p) => p.workspaceDirectory),
      ...(!this.settings.yarnBerry ? this.renderNoHoist() : undefined),
    });

    // Auto-set hoistingLimits for workspaces with bundled deps when using Yarn Berry
    if (this.settings.yarnBerry) {
      for (const p of this.subprojects) {
        if (p.bundledDeps.length > 0) {
          p.package.addField('installConfig', { hoistingLimits: 'workspaces' });
        }
      }
    }

    // The root tsconfig is only there to type-check the projenrc files and to
    // hold project references to the workspaces. Because the dev tsconfig is
    // disabled, `tsconfigDev` aliases `tsconfig`, so we only have a single file
    // to configure here (the `Set` dedupes in case that ever changes).
    for (const tsconfig of new Set([this.tsconfig, this.tsconfigDev])) {
      tsconfig?.file.addOverride('include', ['.projenrc.ts', 'projenrc/**/*.ts']);
      tsconfig?.file.addOverride(
        'references',
        this.subprojects.map((p) => ({ path: p.workspaceDirectory })),
      );
      // The root is not a real compilation unit: it only type-checks projenrc
      // files and holds project references. Emit nothing and root everything at
      // the repo root so the references resolve correctly.
      tsconfig?.file.addOverride('compilerOptions.rootDir', '.');
      tsconfig?.file.addOverride('compilerOptions.outDir', undefined);
      tsconfig?.file.addOverride('compilerOptions.noEmit', true);
    }

    this.package.addField('jest', {
      projects: this.subprojects.map((p) => `<rootDir>/${p.workspaceDirectory}`),
    });
  }

  /**
   * Render the 'nohoist' directive
   *
   * Bundled dependencies must be nohoist'ed, otherwise NPM silently won't bundle them.
   *
   * Renders an object that should be mixed into the `workspaces` object.
   */
  private renderNoHoist(): any {
    const nohoist = this.subprojects.flatMap((p) =>
      p.deps.all
        .filter((dep) => dep.type === DependencyType.BUNDLED)
        .flatMap((dep) => [
          `${p.name}/${dep.name}`,
          `${p.name}/${dep.name}/**`,
        ]),
    );
    return nohoist.length > 0 ? { nohoist } : undefined;
  }

  /**
   * Hooks into the install dependencies cycle
   */
  public postSynthesize() {
    if (this.postInstallDependencies.length) {
      const nodePkg: any = this.package;
      nodePkg.installDependencies({ reason: javascript.InstallReason.PACKAGE_JSON_CHANGED });

      const resolutions = this.postInstallDependencies.flatMap((request) => request());
      if (resolutions.length) {
        nodePkg.installDependencies({ reason: javascript.InstallReason.DEPS_RESOLVED, resolutions });
      }

      this.postInstallDependencies = [];
    }
  }
}

export interface IDependencyResolver {
  resolveDepsAndWritePackageJson(): string[];
}

function getObjFromFile(project: Project, file: string): object {
  return (project.tryFindObjectFile(file) as any)?.obj;
}

/**
 * Options for CdkLabsMonorepo
 */
export interface CdkLabsMonorepoOptions extends MonorepoOptions {}

/**
 * Opinionated implementation of yarn.Monorepo
 * @pjid cdklabs-yarn-monorepo
 */
export class CdkLabsMonorepo extends Monorepo {
  constructor(options: CdkLabsMonorepoOptions) {
    super({
      projenrcTs: true,

      autoApproveUpgrades: true,
      autoApproveOptions: {
        allowedUsernames: ['github-bot', 'cdklabs-automation', 'dependabot[bot]'],
        secret: 'GITHUB_TOKEN',
      },
      ...options,
      githubOptions: {
        ...options.githubOptions,
        mergify: false,
        dependencyReview: true,
      },
      // Deviation from upstream projen: upstream projen defaults to minNodeVersion, but we have too many workflows
      // that use tools that want a recent Node version, so default to a reasonable floating version.
      workflowNodeVersion: options.workflowNodeVersion ?? 'lts/*',
    });

    // Don't pass `projenCredentials` here: `AutoQueue` already falls back to the project's
    // own `githubOptions.projenCredentials` (which defaults to the same PAT, see
    // `GitHub`'s constructor) when `autoQueueOptions.projenCredentials` is not set. Setting
    // it explicitly would unconditionally override `githubOptions.projenCredentials`, so the
    // auto-queue workflow would ignore any environment the caller configured for it and the
    // other workflows (upgrade, self-mutation) would end up running in a different
    // environment than auto-queue.
    new github.MergeQueue(this);
  }
}
