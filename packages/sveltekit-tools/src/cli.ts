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

export const configFileName = 'sveltekit-tools.config.js';

const usage = `Usage: sveltekit-tools <command> [options]

Commands:
  text [paths...]            Report user-visible text outside the message catalogs (default path: src).
  catalogs [directories...]  Check message catalogs ({locale}.json) in each directory.

Options:
  --config <file>            Options module (default: ${configFileName} when present).
  --help                     Show this help.

The options module default-exports { text, catalogs }: text takes the findUncataloguedText options, catalogs the
checkCatalogs options plus directories.`;

async function loadConfig(cwd: string, explicit: string | undefined): Promise<CliConfig> {
  const file = resolve(cwd, explicit ?? configFileName);
  if (!explicit && !existsSync(file)) return {};
  const module = (await import(pathToFileURL(file).href)) as { default?: CliConfig };
  return module.default ?? {};
}

/** Runs the CLI and returns the exit code: 0 clean, 1 findings, 2 usage or configuration error. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const args = [...argv];
  if (args.length === 0 || args.includes('--help')) {
    io.out(usage);
    return args.length === 0 ? 2 : 0;
  }
  let configPath: string | undefined;
  const configIndex = args.indexOf('--config');
  if (configIndex !== -1) {
    configPath = args[configIndex + 1];
    if (!configPath) {
      io.err('--config needs a file.');
      return 2;
    }
    args.splice(configIndex, 2);
  }
  const [command, ...rest] = args;
  let config: CliConfig;
  try {
    config = await loadConfig(io.cwd, configPath);
  } catch (error) {
    io.err(`Cannot load the options module: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  if (command === 'text') {
    const options = { ...config.text, root: config.text?.root ?? io.cwd, ...(rest.length ? { paths: rest } : {}) };
    const findings = await findUncataloguedText(options);
    for (const finding of findings) io.out(`${finding.file}:${finding.line}:${finding.column} ${finding.kind}: ${finding.text}`);
    io.out(`${findings.length} user-visible text(s) outside the catalogs.`);
    return findings.length ? 1 : 0;
  }

  if (command === 'catalogs') {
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
  }

  io.err(`Unknown command: ${command}\n\n${usage}`);
  return 2;
}
