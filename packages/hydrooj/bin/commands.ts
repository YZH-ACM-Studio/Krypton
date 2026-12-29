import fs from 'fs';
import path from 'path';
import cac, { type CAC } from 'cac';
import { shouldLoadHydroRuntime } from '../src/commands/runtime-mode';
import { getAddons } from '../src/options';

export const BUILTIN_ADDONS = [
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '..', '..', 'krypton-permits'),
    path.resolve(__dirname, '..', '..', 'ui-next'),
    path.resolve(__dirname, '..', '..', 'krypton-userbind'),
    path.resolve(__dirname, '..', '..', 'krypton-vigilguard'),
    path.resolve(__dirname, '..', '..', 'krypton-tasks'),
    path.resolve(__dirname, '..', '..', 'krypton-announcement'),
    path.resolve(__dirname, '..', '..', 'krypton-rankboard'),
    path.resolve(__dirname, '..', '..', 'krypton-mindmap'),
    path.resolve(__dirname, '..', '..', 'krypton-collect'),
    path.resolve(__dirname, '..', '..', 'krypton-external-rating'),
    path.resolve(__dirname, '..', '..', 'krypton-campus-net'),
    path.resolve(__dirname, '..', '..', 'krypton-admin-dropbox'),
].filter((dir) => fs.existsSync(path.join(dir, 'package.json')));

function canonicalAddonTarget(addon: string): string {
    try {
        return path.dirname(require.resolve(`${addon}/package.json`));
    } catch {
        return addon;
    }
}

export function resolveAddonCommandTargets(configuredAddons: readonly string[] = getAddons()): string[] {
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const addon of [...BUILTIN_ADDONS, ...configuredAddons]) {
        const canonical = canonicalAddonTarget(addon);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        targets.push(canonical);
    }
    return targets;
}

export function registerAddonCommands(cli: CAC, configuredAddons: readonly string[] = getAddons()): string[] {
    const registered: string[] = [];
    for (const target of resolveAddonCommandTargets(configuredAddons)) {
        try {
            require(`${target}/command.ts`).register(cli);
            registered.push(target);
        } catch {
            try {
                require(`${target}/command.js`).register(cli);
                registered.push(target);
            } catch {}
        }
    }
    return registered;
}

export async function main() {
    const argv = cac().parse(process.argv, { run: false });
    if (shouldLoadHydroRuntime(argv.args, argv.options)) {
        const hydro = require('../src/loader');
        await (argv.args[0] === 'cli' ? hydro.loadCli : hydro.load)();
        return;
    }

    const cli = cac();
    require('../src/commands/install').register(cli);
    require('../src/commands/addon').register(cli);
    require('../src/commands/db').register(cli);
    require('../src/commands/patch').register(cli);
    require('../src/commands/diagnosis').register(cli);
    require('../src/commands/problem-batch-import').register(cli);
    require('../src/commands/problem-tag-backfill').register(cli);
    require('../src/commands/mindmap-migrate-multi').register(cli);
    require('../src/commands/mindmap-merge-courses').register(cli);
    require('../src/commands/mindmap-migrate-v3').register(cli);
    require('../src/commands/function-3049-migration').register(cli);
    require('../src/commands/problem-pid-namespace-migration').register(cli);
    require('../src/commands/classsignin-classroom-migration').register(cli);
    require('../src/commands/problem-audit').register(cli);
    require('../src/commands/contest-recalc-status').register(cli);
    require('../src/commands/set-migrate').register(cli);
    require('../src/commands/set-repair-locked-scores').register(cli);
    require('../src/commands/teach-collab-migrate').register(cli);
    cli.help();
    cli.parse(process.argv, { run: false });
    if (argv.options.help || argv.options.h) return;
    if (!cli.matchedCommand) {
        registerAddonCommands(cli, getAddons());
        cli.parse(process.argv, { run: false });
        if (!cli.matchedCommand) {
            console.log('Unknown command.');
            cli.outputHelp();
            return;
        }
    }

    await cli.runMatchedCommand();
    if (process.env.HYDRO_ADDON_COMMAND_CONTEXT === 'true') {
        await new Promise<void>((resolve, reject) =>
            process.stdout.write('', (error) => {
                if (error) reject(error);
                else resolve();
            }),
        );
        process.exit(0);
    }
}

if (require.main === module || require.main?.filename === path.resolve(__dirname, 'hydrooj.js')) {
    main().catch((error) => {
        const message = error instanceof Error ? error.stack || error.message : String(error);
        process.stderr.write(`${message}\n`, () => process.exit(1));
    });
}
