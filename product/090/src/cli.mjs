// CLI entry: argument parsing, help/version fast paths, install/uninstall, Shell dispatch.
import { VERSION } from './constants.mjs';
import { ShellError, toShellError, toErrorEnvelope } from './errors.mjs';
import { Shell, parseArgv } from './shell.mjs';

function reportError(e, { json, output, error, fallbackCode = 2 }) {
  const err = toShellError(e);
  const code = err.exitCode ?? fallbackCode;
  if (json) output.write(JSON.stringify(toErrorEnvelope(err), null, 2) + '\n');
  else error.write(`error: ${err.code}: ${err.message}\n`);
  return code;
}

export async function main(argv, io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const error = io.error ?? process.stderr;
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (e) {
    return reportError(e, { json: argv.includes('--json'), output, error });
  }
  const json = Boolean(parsed.opts.json);
  if (parsed.opts.version) {
    if (json) output.write(JSON.stringify({ ok: true, product: 'shledy', version: VERSION }, null, 2) + '\n');
    else output.write(`shledy ${VERSION}\n`);
    return 0;
  }
  if (parsed.opts.help && !parsed.command && !parsed.unknownCommand) {
    const sh = new Shell({ input, output, error, env, cwd, opts: parsed.opts });
    if (json) output.write(JSON.stringify({ ok: true, text: sh.helpText(undefined) }, null, 2) + '\n');
    else output.write(sh.helpText(undefined) + '\n');
    return 0;
  }
  if (parsed.unknownCommand && !parsed.opts.help) {
    const err = new ShellError('UNKNOWN_COMMAND', `Unknown command: ${parsed.unknownCommand}. Use help.`, { exitCode: 2 });
    return reportError(err, { json, output, error });
  }
  const shell = new Shell({ input, output, error, env, cwd, opts: parsed.opts });
  try {
    return await shell.run(parsed);
  } catch (e) {
    return reportError(e, { json, output, error, fallbackCode: 1 });
  }
}

export default main;
