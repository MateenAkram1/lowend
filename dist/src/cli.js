#!/usr/bin/env node
/** The command line: `lowend race`, `lowend calibrate`, `lowend devices`. */
import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { calibrateDevice, calibrateHost, renderDeviceCalibration, renderHostCalibration } from './calibrate.js';
import { NETWORKS, loadBundledProfiles } from './profiles.js';
import { race } from './race.js';
import { renderText, toolVersion } from './report.js';
import { UserError, formatSeconds } from './util.js';
const HELP = `lowend ${toolVersion()}
Film how a web page loads on a cheap Android phone, next to this computer.

Usage
  lowend race <url> [options]   Load the page on both, write a side-by-side video and a report
  lowend calibrate              Show how this computer compares with the phone profiles
  lowend calibrate --device     Measure a real phone over USB and write a profile for it
  lowend devices                List the phone profiles

Options for race
  --phone <id|file>      Phone to emulate (default: low-tier)
  --network <id>         ${[...Object.keys(NETWORKS), 'none'].join(', ')} (default: the profile's; none with --device)
  --device               Use a real Android phone over USB instead of emulating one
  --serial <id>          Which phone, when several are connected
  --runs <n>             Load n times per side and report the median (default: 1)
  --timeout <seconds>    Stop watching a load after this long (default: 60)
  --budget <seconds>     Exit with code 2 if the phone needs longer than this to be usable
  --ready <selector>     Also time when this element is ready: on the page, drawn and not disabled
  --scroll-to <selector> With --ready: once the page has settled, scroll this element into view first
  --out <dir>            Folder for the files (default: lowend-out/<page>-<time>)
  --no-video             Do not write the MP4
  --no-gif               Do not write the GIF
  --json                 Print the report as JSON

Options for calibrate
  --device               Measure the phone plugged in over USB
  --serial <id>          Which phone, when several are connected
  --out <file>           Where to write the phone's profile (default: <phone>.json)

Everywhere
  --chrome <path>        The Chrome to use on this computer (or set CHROME_PATH)
  -h, --help             Show this help
  -v, --version          Show the version
`;
function numberOption(name, value, fallback, min, max, whole = false) {
    if (value === undefined)
        return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max || (whole && !Number.isInteger(parsed))) {
        throw new UserError(`--${name} must be ${whole ? 'a whole number' : 'a number'} between ${min} and ${max}; got "${value}".`);
    }
    return parsed;
}
/** Shows a path the short way when it is inside the current folder. */
function shown(path) {
    const short = relative(process.cwd(), path);
    return short !== '' && !short.startsWith('..') ? short : path;
}
async function main(argv) {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                phone: { type: 'string' },
                network: { type: 'string' },
                device: { type: 'boolean' },
                serial: { type: 'string' },
                runs: { type: 'string' },
                timeout: { type: 'string' },
                budget: { type: 'string' },
                ready: { type: 'string' },
                'scroll-to': { type: 'string' },
                out: { type: 'string' },
                'no-video': { type: 'boolean' },
                'no-gif': { type: 'boolean' },
                json: { type: 'boolean' },
                chrome: { type: 'string' },
                help: { type: 'boolean', short: 'h' },
                version: { type: 'boolean', short: 'v' },
            },
        });
    }
    catch (error) {
        throw new UserError(error.message, 'Run "lowend --help" for the options.');
    }
    const { values, positionals } = parsed;
    const [command, ...rest] = positionals;
    if (values.version) {
        console.log(toolVersion());
        return 0;
    }
    if (values.help || command === undefined || command === 'help') {
        console.log(HELP);
        return 0;
    }
    const log = (message) => {
        process.stderr.write(`${message}\n`);
    };
    const chrome = values.chrome ? { chromePath: values.chrome } : {};
    const serial = values.serial ? { serial: values.serial } : {};
    if (command === 'devices') {
        const profiles = loadBundledProfiles();
        const width = Math.max(...profiles.map((profile) => profile.id.length), 2);
        console.log('');
        for (const profile of profiles) {
            const origin = profile.measured ? 'measured on the phone' : 'published target';
            console.log(`  ${profile.id.padEnd(width)}   ${profile.name}: score ${profile.benchmarkIndex} (${origin}), ${NETWORKS[profile.network].label}`);
        }
        console.log('');
        console.log('  Use one with: lowend race <url> --phone <id>. A profile file works too: --phone ./my-phone.json');
        console.log('');
        return 0;
    }
    if (command === 'calibrate') {
        if (values.device) {
            const result = await calibrateDevice({ ...serial, ...(values.out ? { out: values.out } : {}), log });
            console.log(values.json ? JSON.stringify(result, null, 2) : renderDeviceCalibration(result));
        }
        else {
            const result = await calibrateHost({ ...chrome, log });
            console.log(values.json ? JSON.stringify(result, null, 2) : renderHostCalibration(result));
        }
        return 0;
    }
    if (command === 'race') {
        const url = rest[0];
        if (!url)
            throw new UserError('No address given.', 'Usage: lowend race <url>');
        if (rest.length > 1)
            throw new UserError(`Expected one address, got ${rest.length}.`, 'Put options before or after the address, each with its value.');
        if (values.device && values.phone)
            throw new UserError('--phone picks a phone to emulate; it cannot be combined with --device.');
        const budgetSeconds = values.budget === undefined ? null : numberOption('budget', values.budget, 0, 0.1, 600);
        const ready = values.ready?.trim();
        const scrollTo = values['scroll-to']?.trim();
        if (ready === '')
            throw new UserError('--ready needs a CSS selector.', 'For example: --ready "#search"');
        if (scrollTo === '')
            throw new UserError('--scroll-to needs a CSS selector.', 'For example: --scroll-to "#stores"');
        if (scrollTo !== undefined && ready === undefined) {
            throw new UserError('--scroll-to goes with --ready: it says where to scroll before lowend waits for that element.');
        }
        const { report, outDir } = await race({
            url,
            phone: values.phone ?? 'low-tier',
            ...(values.network ? { network: values.network } : {}),
            device: values.device ?? false,
            ...serial,
            ...(values.out ? { outDir: values.out } : {}),
            runs: numberOption('runs', values.runs, 1, 1, 9, true),
            timeoutMs: numberOption('timeout', values.timeout, 60, 5, 600) * 1000,
            ...(ready !== undefined ? { ready } : {}),
            ...(scrollTo !== undefined ? { scrollTo } : {}),
            video: !values['no-video'],
            gif: !values['no-gif'],
            ...chrome,
            log,
        });
        if (values.json) {
            console.log(JSON.stringify(report, null, 2));
        }
        else {
            const paths = {};
            for (const [kind, name] of Object.entries(report.files))
                paths[kind] = shown(`${outDir}/${name}`);
            const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
            console.log(renderText(report, color, paths));
        }
        if (budgetSeconds !== null) {
            const usableMs = report.sides.phone.metrics.usableMs;
            if (usableMs === null || usableMs > budgetSeconds * 1000) {
                const took = usableMs === null ? 'was still busy when lowend stopped watching' : `took ${formatSeconds(usableMs)} to be usable`;
                log(`Over budget: the page ${took} on the ${report.sides.phone.label}; the budget is ${formatSeconds(budgetSeconds * 1000)}.`);
                return 2;
            }
        }
        return 0;
    }
    throw new UserError(`Unknown command "${command}".`, 'Run "lowend --help" for the commands.');
}
main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
}, (error) => {
    if (error instanceof UserError) {
        process.stderr.write(`\nlowend: ${error.message}\n`);
        if (error.hint)
            process.stderr.write(`        ${error.hint}\n`);
        process.stderr.write('\n');
    }
    else {
        process.stderr.write(`\nlowend: unexpected error\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n\n`);
    }
    process.exitCode = 1;
});
