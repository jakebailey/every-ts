import fs from "node:fs";
import path from "node:path";

import { execa } from "execa";

import { ensureDataDir, ExitError, goDir, rimraf, tryStat } from "./common.js";

function getGoOs(): string {
    switch (process.platform) {
        case `win32`:
            return `windows`;
        case `darwin`:
            return `darwin`;
        case `linux`:
            return `linux`;
    }
    throw new ExitError(`Unsupported system ${process.platform} ${process.arch}`);
}

function getGoArch(): string {
    switch (process.arch) {
        case `x64`:
            return `amd64`;
        case `arm64`:
            return `arm64`;
        case `arm`:
            return `armv6l`;
        case `ia32`:
            return `386`;
    }
    throw new ExitError(`Unsupported system ${process.platform} ${process.arch}`);
}

interface GoRelease {
    version: string;
    files: {
        filename: string;
        os: string;
        arch: string;
        kind: string;
    }[];
}

async function hasSystemGoWithToolchain(): Promise<boolean> {
    try {
        const { stdout } = await execa(`go`, [`version`]);
        const match = /go(\d+)\.(\d+)/.exec(stdout);
        if (!match) {
            return false;
        }
        const major = Number(match[1]);
        const minor = Number(match[2]);
        return major > 1 || (major === 1 && minor >= 21);
    } catch {
        return false;
    }
}

const goBinDir = path.join(goDir, `go`, `bin`);
const goExe = path.join(goBinDir, process.platform === `win32` ? `go.exe` : `go`);

async function ensureGo(): Promise<string> {
    await ensureDataDir();
    if (await tryStat(goExe)) {
        return goBinDir;
    }

    const goOs = getGoOs();
    const goArch = getGoArch();

    console.log(`Downloading Go...`);
    const metaResponse = await fetch(`https://go.dev/dl/?mode=json`);
    if (!metaResponse.ok) {
        throw new ExitError(`Failed to fetch Go releases: ${metaResponse.status} ${metaResponse.statusText}`);
    }
    const releases = (await metaResponse.json()) as GoRelease[];
    const file = releases[0]?.files.find((f) => f.kind === `archive` && f.os === goOs && f.arch === goArch);
    if (!file) {
        throw new ExitError(`Could not find Go archive for ${goOs}/${goArch}`);
    }

    const archiveResponse = await fetch(`https://go.dev/dl/${file.filename}`);
    if (!archiveResponse.ok) {
        throw new ExitError(`Failed to download Go: ${archiveResponse.status} ${archiveResponse.statusText}`);
    }
    const buffer = Buffer.from(await archiveResponse.arrayBuffer());

    await rimraf(goDir);
    await fs.promises.mkdir(goDir, { recursive: true });
    try {
        if (file.filename.endsWith(`.zip`)) {
            const AdmZip = (await import(`adm-zip`)).default;
            const zip = new AdmZip(buffer);
            await zip.extractAllToAsync(goDir);
        } else {
            await execa(`tar`, [`-xzf`, `-`, `-C`, goDir], { input: buffer });
        }
    } catch (e) {
        await rimraf(goDir);
        throw e;
    }

    console.log(`Go installed`);
    return goBinDir;
}

let cachedGoEnv: Record<string, string> | undefined;

export async function getGoEnv(): Promise<Record<string, string>> {
    if (cachedGoEnv) {
        return cachedGoEnv;
    }

    if (await hasSystemGoWithToolchain()) {
        cachedGoEnv = { GOTOOLCHAIN: `auto` };
        return cachedGoEnv;
    }

    const bin = await ensureGo();
    cachedGoEnv = {
        GOTOOLCHAIN: `auto`,
        PATH: `${bin}${path.delimiter}${process.env[`PATH`] ?? ``}`,
    };
    return cachedGoEnv;
}
