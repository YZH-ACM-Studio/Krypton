const fs = require('fs-extra');
const path = require('path');
const child = require('child_process');

if (process.env.npm_execpath?.includes('yarn')) {
    if (fs.existsSync('plugins/patch-package/package.json') && fs.existsSync('node_modules/patch-package/package.json')) {
        child.execSync('npx patch-package --patch-dir=plugins/patch-package/patches', { stdio: 'inherit' });
    }
}

const withoutTypes = (data) => ({
    ...data,
    compilerOptions: Object.fromEntries(Object.entries(data.compilerOptions).filter(([k]) => k !== 'types')),
});

/** @type {import('typescript/lib/typescript').CompilerOptions} */
const compilerOptionsBase = {
    target: 'es2022',
    lib: ['esnext'],
    module: 'preserve',
    esModuleInterop: true,
    moduleResolution: 'bundler',
    jsx: 'react-jsx',
    sourceMap: false,
    composite: true,
    skipLibCheck: true,
    strict: false,
    strictBindCallApply: true,
    resolveJsonModule: true,
    experimentalDecorators: true,
    // emitDecoratorMetadata: true,
    incremental: true,
};
const baseOutDir = path.resolve(__dirname, '../.cache/ts-out');
const config = {
    compilerOptions: compilerOptionsBase,
    references: [
        { path: 'tsconfig.ui.json' },
        { path: 'tsconfig.ui-next.json' },
        { path: 'tsconfig.ui-workers.json' },
        { path: 'tsconfig.check.json' },
        { path: 'plugins/tsconfig.json' },
    ],
    files: [],
};
const exclude = ['**/public', '**/frontend', '**/node_modules', '**/dist', '**/__mocks__'];
const configSrc = (name) => ({
    compilerOptions: {
        ...compilerOptionsBase,
        outDir: path.join(baseOutDir, name),
        rootDir: '.',
    },
    include: ['src', 'test', 'bin/**/*.ts', '*.ts', '*.tsx', 'package.json'],
    exclude,
});
const configFlat = (name) => ({
    compilerOptions: {
        ...compilerOptionsBase,
        outDir: path.join(baseOutDir, name),
        rootDir: '.',
        paths: {
            'vj/*': ['../../packages/ui-default/*'],
        },
    },
    include: ['**/*.ts', '**/*.tsx'],
    exclude,
});

for (const name of ['plugins', 'modules']) {
    if (!fs.existsSync(path.resolve(process.cwd(), name))) {
        fs.mkdirSync(path.resolve(process.cwd(), name));
    }
    // Write an empty file to make eslint happy
    fs.writeFileSync(path.resolve(process.cwd(), name, 'nop.ts'), 'export default {};\n');
    fs.writeFileSync(
        path.resolve(process.cwd(), name, 'vue-types.d.ts'),
        'declare module "*.vue" {\n  const content: any;\n  export default content;\n}\n',
    );
}

const modules = Array.from(
    new Set([
        'packages/hydrooj',
        ...['packages', 'framework'].flatMap((i) => fs.readdirSync(path.resolve(process.cwd(), i)).map((j) => `${i}/${j}`)),
    ]),
)
    .filter((i) => !['/.', 'ui-default', 'ui-next'].some((t) => i.includes(t)))
    .filter((i) => fs.statSync(path.resolve(process.cwd(), i)).isDirectory());

const UIConfig = {
    exclude: [
        'packages/ui-default/public',
        'packages/ui-default/backendlib/builder.ts',
        'packages/ui-default/backendlib/markdown.js',
        'packages/ui-default/service-worker.ts',
        'packages/ui-default/components/message/worker.ts',
        '**/node_modules',
    ],
    include: ['ts', 'tsx', 'vue', 'json'].flatMap((ext) => [
        `plugins/**/public/**/*.${ext}`,
        `plugins/**/frontend/**/*.${ext}`,
        `packages/*/frontend/**/*.${ext}`,
        `packages/ui-default/**/*.${ext}`,
    ]),
    compilerOptions: {
        ...compilerOptionsBase,
        module: 'ESNext',
        skipLibCheck: true,
        allowSyntheticDefaultImports: true,
        baseUrl: '.',
        jsx: 'react-jsx',
        outDir: path.join(baseOutDir, 'ui'),

        useDefineForClassFields: true,
        lib: ['esnext', 'DOM', 'DOM.Iterable'],

        /* Bundler mode */
        moduleResolution: 'bundler',
        moduleDetection: 'force',
        allowImportingTsExtensions: true,
        noEmit: true,

        /* Linting */
        noFallthroughCasesInSwitch: true,
        noUncheckedSideEffectImports: true,

        paths: {
            'vj/*': ['./packages/ui-default/*'],
        },
    },
};

const UINextConfig = {
    exclude: ['**/node_modules', 'packages/ui-next/public'],
    include: ['ts', 'tsx'].flatMap((ext) => [
        `packages/ui-next/src/**/*.${ext}`,
        `packages/ui-next/test/**/*.${ext}`,
        `packages/ui-next/vite.config.${ext}`,
        `packages/ui-next/vitest.config.${ext}`,
        `packages/ui-next/capabilities.${ext}`,
        `packages/ui-next/browser-compat.${ext}`,
        `packages/ui-next/exam-load.${ext}`,
        `packages/ui-next/ui-locale.${ext}`,
    ]),
    compilerOptions: {
        ...compilerOptionsBase,
        module: 'ESNext',
        skipLibCheck: true,
        allowSyntheticDefaultImports: true,
        baseUrl: '.',
        jsx: 'react-jsx',
        outDir: path.join(baseOutDir, 'ui-next'),

        strict: true,
        noImplicitAny: true,

        useDefineForClassFields: true,
        lib: ['esnext', 'DOM', 'DOM.Iterable'],

        /* Bundler mode */
        moduleResolution: 'bundler',
        moduleDetection: 'force',
        allowImportingTsExtensions: true,
        noEmit: true,

        /* Linting */
        noFallthroughCasesInSwitch: true,
        noUncheckedSideEffectImports: true,

        paths: {
            '@/*': ['./packages/ui-next/src/*'],
            'vj/*': ['./packages/ui-default/*'],
        },
    },
};

const CheckConfig = {
    exclude: [
        '**/node_modules',
        '**/dist',
        '**/public',
        '**/frontend',
        'packages/ui-next/src',
        'packages/ui-next/test',
        'packages/ui-next/public',
        'packages/ui-next/vite.config.ts',
        'packages/ui-default/service-worker.ts',
        'packages/hydrojudge/vendor',
    ],
    include: [
        'build/**/*.ts',
        'install/**/*.ts',
        'test/**/*.ts',
        'framework/**/*.ts',
        'framework/**/package.json',
        'packages/*/bin/**/*.ts',
        'packages/*/src/**/*.ts',
        'packages/*/test/**/*.ts',
        'packages/*/test/**/*.tsx',
        'packages/*/package.json',
        // Flat packages keep helpers alongside index.ts. UI packages have separate browser projects.
        ...modules.filter((pkg) => pkg.startsWith('packages/')).map((pkg) => `${pkg}/*.ts`),
        'packages/ui-default/index.ts',
        'packages/ui-default/backendlib/**/*.ts',
        'packages/ui-default/utils/error-presenter.ts',
        'packages/ui-next/index.ts',
        'packages/ui-next/capabilities.ts',
        'packages/ui-next/browser-compat.ts',
        'packages/ui-next/exam-load.ts',
        'packages/ui-next/ui-locale.ts',
    ],
    compilerOptions: {
        ...compilerOptionsBase,
        baseUrl: '.',
        rootDir: '.',
        outDir: path.join(baseOutDir, 'check'),
        noEmit: true,
        lib: ['esnext', 'DOM', 'DOM.Iterable'],
        paths: {
            'vj/*': ['./packages/ui-default/*'],
        },
    },
};

const UIWorkersConfig = {
    exclude: ['**/node_modules'],
    include: ['packages/ui-default/service-worker.ts', 'packages/ui-default/components/message/worker.ts'],
    compilerOptions: {
        ...compilerOptionsBase,
        baseUrl: '.',
        outDir: path.join(baseOutDir, 'ui-workers'),
        noEmit: true,
        paths: {
            'vj/*': ['./packages/ui-default/*'],
        },
    },
};

const tryUpdate = (location, content) => {
    const current = fs.existsSync(location) ? fs.readFileSync(location, 'utf-8') : '';
    const expected = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    if (expected !== current) fs.writeFileSync(location, expected);
};

const nm = path.resolve(__dirname, '../node_modules');
fs.ensureDirSync(path.join(nm, '@hydrooj'));
try {
    fs.symlinkSync(path.join(process.cwd(), 'packages/ui-default'), path.join(nm, '@hydrooj/ui-default'), 'dir');
} catch (e) {}

const pluginsConfig = {
    include: ['**/*.ts'],
    exclude,
    compilerOptions: {
        ...compilerOptionsBase,
        rootDir: '.',
        baseUrl: '.',
        outDir: path.join(baseOutDir, 'plugins'),
        skipLibCheck: true,
        paths: {
            'vj/*': ['../packages/ui-default/*'],
        },
    },
};
tryUpdate(path.resolve(process.cwd(), 'plugins', 'tsconfig.json'), pluginsConfig);

for (const pkg of modules) {
    const basedir = path.resolve(process.cwd(), pkg);
    const files = fs.readdirSync(basedir);
    try {
        const name = require(path.join(basedir, 'package.json')).name;
        fs.symlinkSync(basedir, path.join(nm, name), 'dir');
    } catch (e) {}
    if (!files.includes('src') && !files.includes('lib') && !files.filter((i) => i.endsWith('.ts')).length) continue;
    config.references.push({ path: pkg });
    const origConfig = (files.includes('src') ? configSrc : configFlat)(pkg);
    // Domain ranking and integration tests import sibling sources directly.
    // Include them in the same composite project for `tsc -b --noEmit` (TS6310).
    if (pkg === 'packages/hydrooj') {
        origConfig.compilerOptions = { ...origConfig.compilerOptions, rootDir: '..' };
        origConfig.include = [
            ...origConfig.include,
            '../elastic/*.ts',
            '../hydrojudge/package.json',
            '../hydrojudge/src/**/*.ts',
            '../import-hoj/index.ts',
            '../import-qduoj/index.ts',
            '../krypton-admin-dropbox/src/**/*.ts',
            '../krypton-campus-net/src/**/*.ts',
            '../krypton-collect/src/**/*.ts',
            '../krypton-external-rating/src/serialize.ts',
            '../krypton-external-rating/src/types.ts',
            '../krypton-permits/src/**/*.ts',
            '../krypton-userbind/src/**/*.ts',
            '../krypton-vigilguard/src/migration.ts',
        ];
    }
    const expectedConfig = JSON.stringify(pkg.startsWith('modules/') ? withoutTypes(origConfig) : origConfig);
    tryUpdate(path.resolve(basedir, 'tsconfig.json'), expectedConfig);
    if (!files.includes('src')) continue;
    // Create mapping entry
    for (const file of fs.readdirSync(path.resolve(basedir, 'src'))) {
        if (!fs.statSync(path.resolve(basedir, 'src', file)).isFile()) continue;
        const name = file.split('.')[0];
        const filePath = path.resolve(basedir, `${name}.js`);
        if (name === 'index' && !fs.existsSync(filePath)) {
            tryUpdate(filePath, "module.exports = require('./src/index');\n");
        }
    }
}
// Package-local mirror of UINextConfig so `bun run typecheck` works from
// inside packages/ui-next (tsc -b needs a tsconfig.json in the package dir).
const UINextPackageConfig = {
    compilerOptions: {
        ...UINextConfig.compilerOptions,
        composite: undefined,
        outDir: undefined,
        incremental: true,
        tsBuildInfoFile: './node_modules/.cache/ui-next.tsbuildinfo',
        baseUrl: '.',
        paths: {
            '@/*': ['./src/*'],
            'vj/*': ['../ui-default/*'],
        },
    },
    include: [
        'src/**/*.ts',
        'src/**/*.tsx',
        'test/**/*.ts',
        'test/**/*.tsx',
        'vite.config.ts',
        'vitest.config.ts',
        'capabilities.ts',
        'browser-compat.ts',
        'exam-load.ts',
        'ui-locale.ts',
    ],
    exclude: ['node_modules', 'public'],
};
tryUpdate(path.resolve(process.cwd(), 'packages/ui-next', 'tsconfig.json'), UINextPackageConfig);

tryUpdate(path.resolve(process.cwd(), 'tsconfig.ui.json'), UIConfig);
tryUpdate(path.resolve(process.cwd(), 'tsconfig.ui-next.json'), UINextConfig);
tryUpdate(path.resolve(process.cwd(), 'tsconfig.ui-workers.json'), UIWorkersConfig);
tryUpdate(path.resolve(process.cwd(), 'tsconfig.check.json'), CheckConfig);
tryUpdate(path.resolve(process.cwd(), 'tsconfig.json'), config);
