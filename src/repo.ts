import fs from "node:fs";
import path from "node:path";

import { cmdShimIfExists } from "@zkochan/cmd-shim";
import { execa } from "execa";

import {
    binDir,
    buildCommitHashPath,
    ExitError,
    hashFile,
    nodeModulesHashPath,
    revParse,
    rimraf,
    tsDir,
} from "./common.js";
import { runInNode } from "./fnm.js";
import { ensureRepo, resetTypeScript } from "./git.js";
import { getGoEnv } from "./go.js";

function getExecutableName(name: string) {
    if (process.platform === `win32`) {
        // Workaround for https://github.com/Schniz/fnm/issues/1054
        return `${name}.cmd`;
    }
    return name;
}

export function isGoTypeScript() {
    return fs.existsSync(path.join(tsDir, `tsc`, `go.mod`));
}

function getProjectDir() {
    if (isGoTypeScript() && fs.existsSync(path.join(tsDir, `tsc`, `Herebyfile.mjs`))) {
        return path.join(tsDir, `tsc`);
    }
    return tsDir;
}

async function getBuildCommand(projectDir: string) {
    const dir = await fs.promises.readdir(projectDir);
    let name;
    if (dir.some((v) => v.includes(`Herebyfile`))) {
        name = `hereby`;
    } else if (dir.some((v) => v.includes(`Jakefile`))) {
        name = `jake`;
    } else if (dir.some((v) => v.includes(`Gulpfile`))) {
        name = `gulp`;
    } else {
        throw new ExitError(`build command unknown`);
    }

    return path.join(`node_modules`, `.bin`, getExecutableName(name));
}

async function getCommitDate() {
    const { stdout } = await execa(`git`, [`log`, `-1`, `--format=%cI`], { cwd: tsDir });
    return stdout;
}

function hasPackageLock(projectDir: string) {
    return fs.existsSync(path.join(projectDir, `package-lock.json`));
}

async function getPackageManagerCommand(projectDir: string) {
    const packageJsonContents = await fs.promises.readFile(path.join(projectDir, `package.json`), `utf8`);
    const packageJson = JSON.parse(packageJsonContents);
    const packageManager = packageJson?.packageManager;
    if (typeof packageManager === `string`) {
        const spec = packageManager.split(`+`)[0];
        return [getExecutableName(`npx`), `--yes`, spec];
    }
    return [getExecutableName(`npm`)];
}

async function tryInstall(projectDir: string, nodeVersion: string) {
    const packageManagerCommand = await getPackageManagerCommand(projectDir);

    if (hasPackageLock(projectDir)) {
        let oldHash: string;
        try {
            oldHash = await fs.promises.readFile(nodeModulesHashPath, `utf8`);
        } catch {
            oldHash = ``;
        }

        const newHash = await hashFile(path.join(projectDir, `package-lock.json`));
        if (oldHash === newHash && fs.existsSync(path.join(projectDir, `node_modules`))) {
            return;
        }

        // TODO: remember previous package-lock.json hash and skip?
        try {
            await runInNode(nodeVersion, [...packageManagerCommand, `ci`], { cwd: projectDir });
            await fs.promises.writeFile(nodeModulesHashPath, newHash, `utf8`);
            return;
        } catch {}
    }

    await rimraf(nodeModulesHashPath);
    await rimraf(path.join(projectDir, `node_modules`));
    const commitDate = await getCommitDate();
    await runInNode(nodeVersion, [...packageManagerCommand, `install`, `--before=${commitDate}`], { cwd: projectDir });
}

const badLocales = [
    [/pt-BR/g, `pt-BR`, `pt-br`],
    [/zh-CN/g, `zh-CN`, `zh-cn`],
    [/zh-TW/g, `zh-TW`, `zh-tw`],
] as const;

async function fixBuild() {
    // Early builds of TS were produced on a case-insensitive file system; confusingly
    // the input and output files plus the build config were inconsistent, so we need
    // to fix them up.
    // Not including Gulpfile.mjs; the problem was fixed before that was added.
    for (const file of [`Jakefile.js`, `Gulpfile.ts`, `Gulpfile.js`]) {
        const p = path.join(tsDir, file);
        if (!fs.existsSync(p)) {
            continue;
        }
        let contents = await fs.promises.readFile(p, `utf8`);
        for (const [re, bad, good] of badLocales) {
            contents = contents.replace(re, good);
            await rimraf(path.join(tsDir, `lib`, bad));
        }
        await fs.promises.writeFile(p, contents, `utf8`);
    }
}

const jsBuildFuncs = [
    async () => {
        const buildCommand = await getBuildCommand(tsDir);
        await runInNode(`20`, [buildCommand, `local`], { cwd: tsDir });
        await runInNode(`20`, [buildCommand, `LKG`], { cwd: tsDir });
    },
    async () => {
        const buildCommand = await getBuildCommand(tsDir);
        await runInNode(`8`, [buildCommand, `local`], { cwd: tsDir });
        await runInNode(`8`, [buildCommand, `LKG`], { cwd: tsDir });
    },
];

async function buildGo(projectDir: string) {
    const goEnv = await getGoEnv();
    const buildCommand = await getBuildCommand(projectDir);
    await resetTypeScript(`node_modules`);
    await runInNode(`24`, [buildCommand, `local`], {
        cwd: projectDir,
        env: { ...goEnv, CI: `1` },
    });
}

async function tryBuildFns(projectDir: string) {
    if (isGoTypeScript()) {
        await buildGo(projectDir);
        return;
    }

    let lastError: unknown;
    for (const fn of jsBuildFuncs) {
        try {
            try {
                await resetTypeScript(`node_modules`, `built`);
                await fixBuild();
                await fn();
                return;
            } catch (e) {
                lastError = e;
            }

            await resetTypeScript(`node_modules`);
            await fixBuild();
            await fn();
            return;
        } catch (e) {
            lastError = e;
        }
    }
    throw lastError;
}

async function ensureBuiltWorker() {
    const { stdout: commitHash } = await execa(`git`, [`rev-parse`, `HEAD`], { cwd: tsDir });
    try {
        const contents = await fs.promises.readFile(buildCommitHashPath, `utf8`);
        if (contents === commitHash) {
            return false;
        }
    } catch {
        await rimraf(buildCommitHashPath);
    }

    console.log(`Building TypeScript...`);

    const projectDir = getProjectDir();
    const nodeVersion = isGoTypeScript() ? `24` : `20`;

    let succeeded = false;
    try {
        if (!hasPackageLock(projectDir) && fs.existsSync(path.join(projectDir, `node_modules`))) {
            try {
                await tryBuildFns(projectDir);
                succeeded = true;
                return true;
            } catch {
                // ignore
            }
        }

        await tryInstall(projectDir, nodeVersion);
        await tryBuildFns(projectDir);
        succeeded = true;
        return true;
    } finally {
        if (succeeded) {
            await fs.promises.writeFile(buildCommitHashPath, commitHash, `utf8`);
        }
    }
}

// TODO: maintain a file with the last commit hash that was built, like the package-lock.json hash
export async function ensureBuilt() {
    await ensureRepo();
    try {
        const didBuild = await ensureBuiltWorker();
        if (didBuild) {
            const paths = getPaths();
            if (paths.isNative) {
                await execa(paths.tsc, [`--version`], { stdout: `ignore` });
            } else {
                await execa(`node`, [paths.tsc, `--version`], { stdout: `ignore` }); // TODO: needed?
            }

            await rimraf(binDir);
            await fs.promises.mkdir(binDir, { recursive: true });
            const tscBin = path.join(binDir, `tsc`);
            const tsserverBin = path.join(binDir, `tsserver`);

            await cmdShimIfExists(paths.tsc, tscBin);
            if (paths.tsserver) {
                await cmdShimIfExists(paths.tsserver, tsserverBin);
            }
            console.log(`TypeScript built successfully!`);
        }
    } catch (e) {
        console.error(e);
        throw new ExitError(`Unable to build typescript at rev ${await revParse(`HEAD`)}; please file a bug!`);
    }
}

export function getPaths() {
    if (isGoTypeScript()) {
        const baseDir = path.join(getProjectDir(), `built`, `local`);
        const ext = process.platform === `win32` ? `.exe` : ``;
        const tscPath = path.join(baseDir, `tsc${ext}`);
        const tsgoPath = path.join(baseDir, `tsgo${ext}`);
        return {
            baseDir,
            tsc: fs.existsSync(tscPath) ? tscPath : tsgoPath,
            tsserver: undefined,
            isNative: true,
        };
    }

    const baseDir = fs.existsSync(path.join(tsDir, `lib`, `tsc.js`))
        ? path.join(tsDir, `lib`)
        : path.join(tsDir, `bin`);

    return {
        baseDir,
        tsc: path.join(baseDir, `tsc.js`),
        tsserver: path.join(baseDir, `tsserver.js`),
        isNative: false,
    };
}
