#!/usr/bin/env node
import { runCli } from '../utils/client/cli.js';

process.exitCode = await runCli(process.argv.slice(2), {
	stdout: (text) => process.stdout.write(text),
	stderr: (text) => process.stderr.write(text),
	cwd: process.cwd(),
});
