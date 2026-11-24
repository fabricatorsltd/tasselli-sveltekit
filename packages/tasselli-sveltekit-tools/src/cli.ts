import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkCatalogDirectory, type CatalogCheckOptions } from './catalogs.ts';
import { findUncataloguedText, type TextGuardOptions } from './text.ts';

export interface CliConfig {
  text?: TextGuardOptions;
  catalogs?: CatalogCheckOptions & { directories?: readonly string[] };
}

export interface CliIo {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const configFileNames = ['tasselli-sveltekit-tools.config.js', 'tasselli-sveltekit-tools.config.mjs'];

const usage = `Usage: tasselli-sveltekit-tools <command> [options]

Commands:
  text [paths...]            Report user-visible text outside the message catalogs (default path: src).
  catalogs [directories...]  Check message catalogs ({locale}.json) in each directory.

Options:
  --config <file>            Options module (default: tasselli-sveltekit-tools.config.js or .mjs when present).
  --help                     Show this help.

The options module is an ES module that default-exports { text, catalogs }: text takes the findUncataloguedText
options, catalogs the checkCatalogs options plus directories. Exit codes: 0 clean, 1 findings, 2 usage or
configuration error.`;

async function loadConfig(cwd: string, explicit: string | undefined): Promise<CliConfig> {
  const file = explicit ? resolve(cwd, explicit) : configFileNames.map((name) => resolve(cwd, name)).find((path) => existsSync(path));
  if (!file) return {};
  const module = (await import(pathToFileURL(file).href)) as { default?: CliConfig };
  return module.default ?? {};
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs the CLI and returns the exit code: 0 clean, 1 findings, 2 usage or configuration error. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const args: string[] = [];
  let configPath: string | undefined;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--help') help = true;
    else if (arg === '--config') {
      configPath = argv[++index];
      if (!configPath) {
        io.err('--config needs a file.');
        return 2;
      }
    } else if (arg.startsWith('--config=')) configPath = arg.slice('--config='.length);
    else if (arg.startsWith('-')) {
      io.err(`Unknown option: ${arg}\n\n${usage}`);
      return 2;
    } else args.push(arg);
  }
  if (help) {
    io.out(usage);
    return 0;
  }
  const [command, ...rest] = args;
  if (command !== 'text' && command !== 'catalogs') {
    if (command) io.err(`Unknown command: ${command}\n`);
    io.err(usage);
    return 2;
  }
  let config: CliConfig;
  try {
    config = await loadConfig(io.cwd, configPath);
  } catch (error) {
    io.err(`Cannot load the options module: ${message(error)}`);
    return 2;
  }

  try {
    if (command === 'text') {
      const root = resolve(io.cwd, config.text?.root ?? '.');
      const findings = await findUncataloguedText({ ...config.text, root, ...(rest.length ? { paths: rest } : {}) });
      for (const finding of findings) io.out(`${finding.file}:${finding.line}:${finding.column} ${finding.kind}: ${finding.text}`);
      io.out(`${findings.length} user-visible text(s) outside the catalogs.`);
      return findings.length ? 1 : 0;
    }
    const { directories, ...options } = config.catalogs ?? {};
    const targets = rest.length ? rest : (directories ?? []);
    if (targets.length === 0) {
      io.err('Name at least one catalog directory.');
      return 2;
    }
    let count = 0;
    for (const directory of targets) {
      for (const issue of await checkCatalogDirectory(resolve(io.cwd, directory), options)) {
        count++;
        const where = [issue.locale && `${directory}/${issue.locale}.json`, issue.key].filter(Boolean).join(' ');
        io.out(`${where || directory}: ${issue.code}: ${issue.message}`);
      }
    }
    io.out(`${count} catalog issue(s).`);
    return count ? 1 : 0;
  } catch (error) {
    io.err(message(error));
    return 2;
  }
}
